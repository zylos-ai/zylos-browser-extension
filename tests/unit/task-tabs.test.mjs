// @vitest-environment node
import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { observationCdp } from '../fixtures/observation-cdp.mjs';

async function fixture() {
  const event = () => {
    const handlers = [];
    return {
      addListener: (f) => handlers.push(f),
      emit: (...args) => handlers.forEach((f) => f(...args)),
    };
  };
  const tabs = new Map(
    [1, 2].map((id) => [
      id,
      {
        id,
        index: id - 1,
        windowId: 1,
        groupId: -1,
        incognito: false,
        active: id === 1,
        url: `https://example.com/user-${id}`,
        title: `User ${id}`,
      },
    ]),
  );
  const groups = new Map();
  const attached = new Set();
  const calls = [];
  const pruneGroups = () => {
    for (const id of groups.keys())
      if (![...tabs.values()].some((t) => t.groupId === id)) groups.delete(id);
  };
  let nextTab = 3,
    nextGroup = 10;
  const getTab = (id) => {
    if (!tabs.has(id)) throw new Error('No tab');
    return tabs.get(id);
  };
  globalThis.chrome = {
    webNavigation: {
      getFrame: async ({ tabId }) => ({ url: getTab(tabId).url, documentId: 'current-document' }),
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: {
      get: async (id) => ({ ...getTab(id) }),
      query: async (q) =>
        [...tabs.values()].filter(
          (t) =>
            (q.windowId === undefined || t.windowId === q.windowId) &&
            (q.active === undefined || t.active === q.active),
        ),
      create: async (props) => {
        const t = { id: nextTab++, groupId: -1, incognito: false, title: 'Work', ...props };
        tabs.set(t.id, t);
        calls.push({ method: 'tabs.create', ...props });
        return { ...t };
      },
      group: async (props) => {
        if (props.groupId === undefined)
          assert.equal(
            props.createProperties?.windowId,
            getTab(props.tabIds[0]).windowId,
            'New groups must explicitly use the task window, not Chrome focus',
          );
        const id = props.groupId ?? nextGroup++;
        if (!groups.has(id)) groups.set(id, { id });
        for (const tabId of props.tabIds) getTab(tabId).groupId = id;
        return id;
      },
      update: async (id, props) => {
        Object.assign(getTab(id), props);
        calls.push({ method: 'tabs.update', id, ...props });
        return { ...getTab(id) };
      },
      onCreated: event(),
      onUpdated: event(),
      onActivated: event(),
      onDetached: event(),
      onRemoved: event(),
    },
    tabGroups: {
      onRemoved: event(),
      update: async (id, props) => {
        if (!groups.has(id)) throw new Error('No group');
        Object.assign(groups.get(id), props);
        calls.push({ method: 'tabGroups.update', id, ...props });
        return groups.get(id);
      },
    },
    windows: { onRemoved: event(), update: async () => {} },
    debugger: {
      attach: async ({ tabId }) => attached.add(tabId),
      detach: async ({ tabId }) => attached.delete(tabId),
      getTargets: async () => [...attached].map((tabId) => ({ tabId, attached: true })),
      onDetach: event(),
      onEvent: event(),
      sendCommand: async (target, method, params) => {
        calls.push({ tabId: target.tabId, method, params });
        const observation = observationCdp(method, params);
        if (observation) return observation;
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
        if (method === 'Runtime.evaluate')
          return { result: { value: { width: 800, height: 600, reducedMotion: true } } };
        if (method === 'DOM.getNodeForLocation') return { backendNodeId: 1, frameId: 'main' };
        if (method === 'DOM.describeNode') return { node: { nodeName: 'DIV' } };
        return {};
      },
    },
  };
  const storageData = { local: {}, session: {} };
  chrome.storage = Object.fromEntries(
    ['local', 'session'].map((area) => [
      area,
      {
        get: async (key) => ({ [key]: storageData[area][key] }),
        set: async (values) => Object.assign(storageData[area], structuredClone(values)),
      },
    ]),
  );
  chrome.tabs.remove ??= async (id) => {
    tabs.delete(id);
    attached.delete(id);
    pruneGroups();
  };
  chrome.tabs.ungroup ??= async (id) => {
    getTab(id).groupId = -1;
    pruneGroups();
  };
  vi.resetModules();
  const executor = await import('../../utils/automation/executor');
  executor.initializeExecutor();
  const command = (command) => executor.execute(command, Date.now() + 10000);
  const start = () =>
    executor.createTask({
      sourceTabId: 1,
      windowId: 1,
      url: 'https://example.com/task',
      taskId: crypto.randomUUID(),
    });
  return { executor, tabs, groups, attached, calls, command, start };
}

test.each(['mouseMoved', 'mousePressed', 'mouseReleased'])(
  'navigation during %s only completes an acknowledged full click',
  async (event) => {
    const s = await fixture();
    await s.start();
    const tab = s.tabs.get(s.executor.currentControl().tabId);
    const send = chrome.debugger.sendCommand;
    let navigated = false;
    chrome.debugger.sendCommand = async (target, method, params) => {
      const result = await send(target, method, params);
      if (!navigated && method === 'Input.dispatchMouseEvent' && params.type === event) {
        navigated = true;
        tab.url = 'https://example.com/post';
        chrome.tabs.onUpdated.emit(tab.id, { url: tab.url }, { ...tab });
      }
      return result;
    };
    const click = s.command({ op: 'click', x: 100, y: 100 });
    if (event === 'mouseReleased') {
      assert.deepEqual(await click, {
        done: true,
        navigating: true,
        needsObservation: true,
        tabId: tab.id,
        url: tab.url,
      });
      assert.equal(
        s.calls.filter(
          (c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased',
        ).length,
        1,
      );
    } else {
      await assert.rejects(click, (e) => e.code === 'PAGE_CHANGED');
      assert.equal(
        s.calls.filter(
          (c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased',
        ).length,
        0,
      );
    }
    await s.executor.release();
  },
);

test('revoked control after mouse release is still stopped, never turned into navigation success', async () => {
  const s = await fixture();
  await s.start();
  const send = chrome.debugger.sendCommand;
  chrome.debugger.sendCommand = async (target, method, params) => {
    const result = await send(target, method, params);
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased')
      await s.executor.release();
    return result;
  };
  await assert.rejects(s.command({ op: 'click', x: 100, y: 100 }), (e) => e.code === 'STOPPED');
  assert.equal(s.executor.currentControl(), null);
});

test('a final answer releases control and retains all result pages across recovery and a new task', async () => {
  const s = await fixture();
  await s.start();
  await s.command({ op: 'new-tab', url: 'https://example.com/video' });
  const previous = s.executor.currentControl();
  const clearBadge = vi.spyOn(chrome.action, 'setBadgeText');
  // No finish/finalize command is needed before the answer.
  const completing = s.executor.completeTask();
  assert.equal(s.executor.currentControl(), null);
  await completing;
  assert.equal(s.attached.size, 0);
  assert.equal(s.groups.size, 0);
  assert.ok(clearBadge.mock.calls.some(([value]) => value.text === ''));
  const { recoverTasks } = await import('../../utils/automation/task-lifecycle');
  await recoverTasks();
  await s.start();
  assert.notEqual(s.executor.currentControl().sessionId, previous.sessionId);
  for (const id of previous.tabIds) assert.equal(s.tabs.get(id)?.groupId, -1);
  assert.ok(s.tabs.has(1) && s.tabs.has(2));
  await s.executor.release();
  for (const id of previous.tabIds) assert.ok(s.tabs.has(id));
});

test('final reply revokes an in-flight task creation before it can restore control', async () => {
  const s = await fixture();
  const create = chrome.tabs.create;
  let unblock;
  let entered;
  const pending = new Promise((resolve) => {
    entered = resolve;
  });
  chrome.tabs.create = async (props) => {
    const tab = await create(props);
    entered();
    await new Promise((resolve) => {
      unblock = resolve;
    });
    return tab;
  };
  const started = s.start();
  const rejected = assert.rejects(started, (e) => e.code === 'STOPPED');
  await pending;
  await s.executor.completeTask();
  unblock();
  await rejected;
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.attached.size, 0);
  assert.deepEqual([...s.tabs.keys()], [1, 2]);
});

test('a cleanup retry preserves result tabs even when detachment or ungrouping fails', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  const ungroup = chrome.tabs.ungroup;
  chrome.tabs.ungroup = async () => {
    throw new Error('ungroup failed');
  };
  const detach = chrome.debugger.detach;
  chrome.debugger.detach = async () => {
    throw new Error('detach failed');
  };
  await assert.rejects(s.executor.completeTask());
  assert.equal(s.executor.currentControl(), null);
  chrome.tabs.ungroup = ungroup;
  chrome.debugger.detach = detach;
  await s.executor.completeTask();
  const { recoverTasks } = await import('../../utils/automation/task-lifecycle');
  await recoverTasks();
  assert.equal(s.tabs.get(task.tabId)?.groupId, -1);
  assert.equal(s.attached.size, 0);
});

test('finalize closes only task-created temporary tabs, keeps explicit results, and rejects old tasks', async () => {
  const s = await fixture();
  await s.start();
  assert.deepEqual(
    s.calls.find((c) => c.method === 'tabs.create'),
    {
      method: 'tabs.create',
      windowId: 1,
      index: 1,
      openerTabId: 1,
      url: 'https://example.com/task',
      active: true,
    },
  );
  const task = s.executor.currentControl();
  const result = await s.command({ op: 'new-tab', url: 'https://example.com/result' });
  s.tabs.get(2).groupId = task.groupId; // A user tab in the group is still not ours.
  await s.command({ op: 'pause' });
  assert.ok(s.tabs.has(task.tabId));
  assert.equal(s.attached.size, 0);
  const receipt = await s.command({ op: 'finalize', taskId: task.sessionId, keep: [result.tabId] });
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.tabs.has(task.tabId), false);
  assert.ok(s.tabs.has(1) && s.tabs.has(2) && s.tabs.has(result.tabId));
  assert.equal(s.tabs.get(result.tabId).groupId, -1);
  assert.deepEqual(await s.command({ op: 'finalize', taskId: task.sessionId, keep: [] }), receipt);
  await s.start();
  await assert.rejects(
    s.command({ op: 'finalize', taskId: task.sessionId, keep: [] }),
    (e) => e.code === 'STALE_TASK',
  );
  assert.ok(s.tabs.has(s.executor.currentControl().tabId));
  await s.executor.release();
});

test('handoff keeps the group; completion removes it without a terminal-status rename', async () => {
  for (const outcome of ['temporary', 'deliverable', 'stop']) {
    const s = await fixture();
    await s.start();
    const task = s.executor.currentControl();
    assert.equal(task.phase, 'ready');
    assert.equal(s.groups.get(task.groupId).title, 'zylos');
    await s.command({ op: 'pause' });
    assert.equal(s.executor.currentControl().phase, 'paused');
    assert.equal(s.groups.get(task.groupId).title, 'zylos');
    assert.equal(s.tabs.get(task.tabId).groupId, task.groupId);
    assert.equal(s.attached.size, 0);
    // Finishing detaches the debugger while the paused task retains its group.
    await s.command({ op: 'finish' });
    assert.equal(s.executor.currentControl().phase, 'finished');
    assert.equal(s.groups.get(task.groupId).title, 'zylos');
    if (outcome === 'stop') await s.command({ op: 'stop' });
    else
      await s.command({
        op: 'finalize',
        taskId: task.sessionId,
        keep: outcome === 'deliverable' ? [task.tabId] : [],
      });
    assert.equal(s.groups.has(task.groupId), false);
    assert.equal(s.executor.currentControl(), null);
    assert.equal(s.tabs.has(task.tabId), outcome === 'deliverable');
    if (outcome === 'deliverable') assert.equal(s.tabs.get(task.tabId).groupId, -1);
    assert.ok(s.tabs.has(1) && s.tabs.has(2));
    assert.equal(
      s.calls.some((c) => c.method === 'tabGroups.update' && /已停止|已完成/.test(c.title)),
      false,
    );
  }
});

test('failed cleanup revokes control, keeps its journal and retention decision, then retries safely', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  const result = await s.command({ op: 'new-tab', url: 'https://example.com/result' });
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async () => {
    throw new Error('Browser busy');
  };
  await assert.rejects(
    s.command({ op: 'finalize', taskId: task.sessionId, keep: [result.tabId] }),
    (e) => e.code === 'CLEANUP_PENDING',
  );
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.attached.size, 0);
  const journal = (await chrome.storage.local.get('taskCleanupV1')).taskCleanupV1;
  assert.equal(journal[0].pending, true);
  chrome.tabs.remove = remove;
  await s.command({ op: 'finalize', taskId: task.sessionId, keep: [] });
  assert.equal(s.tabs.has(task.tabId), false);
  assert.ok(s.tabs.has(result.tabId));
  assert.deepEqual((await chrome.storage.local.get('taskCleanupV1')).taskCleanupV1, []);
});

test('moved task tabs are handed to user; worker recovery closes only verified owned leftovers', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  s.tabs.get(task.tabId).groupId = -1;
  await s.executor.release();
  assert.ok(s.tabs.has(task.tabId));
  await s.start();
  const next = s.executor.currentControl();
  await s.executor.release(false); // Simulate lost control with a persisted task journal.
  vi.resetModules();
  const { recoverTasks } = await import('../../utils/automation/task-lifecycle');
  await recoverTasks();
  assert.equal(s.tabs.has(next.tabId), false);
  assert.ok(s.tabs.has(1) && s.tabs.has(2) && s.tabs.has(task.tabId));
});

test('browser-session change never deletes tabs based on old persisted numeric IDs', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  await s.executor.release(false);
  await chrome.storage.session.set({ taskBrowserNonce: 'different-browser-session' });
  vi.resetModules();
  const { recoverTasks, cleanupWarning } = await import('../../utils/automation/task-lifecycle');
  await recoverTasks();
  assert.ok(s.tabs.has(task.tabId));
  assert.ok(cleanupWarning());
});

test('recovery does not clean a newly recorded active task; finalize does not claim failed detach succeeded', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  await s.command({ op: 'open', url: 'https://example.com/task' });
  const { recoverTasks } = await import('../../utils/automation/task-lifecycle');
  await recoverTasks();
  assert.ok(s.tabs.has(task.tabId));
  const detach = chrome.debugger.detach;
  chrome.debugger.detach = async () => {
    throw new Error('detach failed');
  };
  await assert.rejects(
    s.command({ op: 'finalize', taskId: task.sessionId, keep: [] }),
    (e) => e.code === 'DEBUGGER_DETACH_FAILED',
  );
  assert.equal(s.executor.currentControl(), null);
  assert.ok(s.tabs.has(task.tabId));
  chrome.debugger.detach = detach;
  await s.command({ op: 'finalize', taskId: task.sessionId, keep: [] });
  assert.equal(s.tabs.has(task.tabId), false);
});

test('cancelling while creating a new tab rolls back that tab without touching user tabs', async () => {
  const s = await fixture();
  const create = chrome.tabs.create;
  chrome.tabs.create = async (props) => {
    await s.executor.release();
    return create(props);
  };
  await assert.rejects(s.start(), (e) => e.code === 'STOPPED');
  assert.deepEqual([...s.tabs.keys()], [1, 2]);
});

test('work tab stays the target when user focus changes and never navigates a personal tab', async () => {
  const s = await fixture();
  await s.start();
  const c = s.executor.currentControl();
  assert.equal(c.scope, 'task');
  assert.notEqual(c.tabId, 1);
  assert.equal(s.tabs.get(c.tabId).active, true);
  assert.equal(s.tabs.get(1).groupId, -1);
  assert.equal(s.groups.get(c.groupId).color, 'green');
  await s.command({ op: 'open', url: 'https://example.com/agent-work' });
  assert.equal(s.tabs.get(1).url, 'https://example.com/user-1');
  assert.equal(s.tabs.get(c.tabId).url, 'https://example.com/agent-work');
  chrome.tabs.onActivated.emit({ windowId: 1, tabId: 2 });
  await s.command({ op: 'click', x: 100, y: 80 });
  const inputCalls = s.calls.filter((call) => call.method.startsWith('Input.'));
  assert.ok(inputCalls.length > 1);
  assert.ok(inputCalls.every((call) => call.tabId === c.tabId));
  assert.equal(inputCalls.filter((call) => call.params.type === 'mousePressed').length, 1);
  assert.equal(
    s.calls.some((c) => c.method === 'tabs.update' && c.active),
    false,
  );
  assert.deepEqual(
    (await s.command({ op: 'tabs', scope: 'task' })).tabs.map((t) => t.id),
    [c.tabId],
  );
  await s.executor.release();
});

test('group membership alone never selects a tab; moving the target out revokes control', async () => {
  const s = await fixture();
  await s.start();
  const c = s.executor.currentControl();
  s.tabs.get(2).groupId = c.groupId;
  chrome.tabs.onUpdated.emit(2, { groupId: c.groupId }, s.tabs.get(2));
  assert.deepEqual(
    (await s.command({ op: 'tabs', scope: 'task' })).tabs.map((t) => t.id),
    [c.tabId],
  );
  await assert.rejects(
    s.command({ op: 'switch-tab', tabId: 999 }),
    (e) => e.code === 'TAB_NOT_GRANTED',
  );
  s.tabs.get(c.tabId).groupId = -1;
  chrome.tabs.onUpdated.emit(c.tabId, { groupId: -1 }, s.tabs.get(c.tabId));
  assert.equal(s.executor.currentControl(), null);
  await s.executor.release();
  assert.equal(s.attached.size, 0);
});

test('finish retains only work tabs; resume does not follow focus; closing a parked target stops', async () => {
  const s = await fixture();
  await s.start();
  const c = s.executor.currentControl();
  await s.command({ op: 'finish' });
  assert.equal(s.groups.get(c.groupId).title, 'zylos');
  assert.equal(s.groups.get(c.groupId).color, 'grey');
  assert.equal(s.attached.size, 0);
  s.tabs.get(1).active = false;
  s.tabs.get(2).active = true;
  chrome.tabs.onActivated.emit({ windowId: 1, tabId: 2 });
  await s.command({ op: 'snapshot' });
  assert.equal(s.executor.currentGrant().id, c.tabId);
  assert.equal(s.executor.currentControl().phase, 'ready');
  await s.command({ op: 'finish' });
  s.tabs.delete(c.tabIds[0]);
  chrome.tabs.onRemoved.emit(c.tabIds[0]);
  assert.equal(s.executor.currentControl(), null);
  await s.executor.release();
  await assert.rejects(
    s.command({ op: 'open', url: 'https://example.com/' }),
    (e) => e.code === 'CONTROL_NOT_GRANTED',
  );
  assert.equal(s.tabs.get(2).url, 'https://example.com/user-2');
});

test('additional task tabs and logical switches do not change browser focus', async () => {
  const s = await fixture();
  await s.start();
  const c = s.executor.currentControl();
  const created = await s.command({ op: 'new-tab', url: 'https://example.com/work-2' });
  assert.equal(s.tabs.get(created.tabId).active, false);
  assert.equal(s.tabs.get(created.tabId).groupId, c.groupId);
  assert.equal(s.executor.currentGrant().id, created.tabId);
  await s.command({ op: 'switch-tab', tabId: c.tabId });
  assert.equal(s.executor.currentGrant().id, c.tabId);
  assert.equal(
    s.calls.some((c) => c.method === 'tabs.update' && c.active),
    false,
  );
  await s.executor.revealTask();
  assert.ok(
    s.calls.some(
      (c) => c.method === 'tabs.update' && c.id === s.executor.currentControl().tabId && c.active,
    ),
  );
  await s.executor.release();
  assert.equal(s.groups.has(c.groupId), false, 'The empty task group disappears');
  assert.equal(s.tabs.has(created.tabId), false, 'Stop closes task-created temporary pages');
});

test('stop while a new work tab is being created cannot resurrect consent', async () => {
  const s = await fixture();
  let entered, proceed;
  const started = new Promise((r) => {
    entered = r;
  });
  const continuation = new Promise((r) => {
    proceed = r;
  });
  const create = chrome.tabs.create;
  chrome.tabs.create = async (props) => {
    entered();
    await continuation;
    return create(props);
  };
  const pending = s.start();
  const rejected = assert.rejects(pending, (e) => e.code === 'STOPPED');
  await started;
  await s.executor.release();
  proceed();
  await rejected;
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.attached.size, 0);
});

test('additional work tabs are bounded; removing a non-target never adopts another tab', async () => {
  const s = await fixture();
  await s.start();
  for (let i = 0; i < 7; i++)
    await s.command({ op: 'new-tab', url: `https://example.com/work-${i}` });
  const c = s.executor.currentControl();
  await assert.rejects(
    s.command({ op: 'new-tab', url: 'https://example.com/too-many' }),
    (e) => e.code === 'TASK_TAB_LIMIT',
  );
  s.tabs.delete(c.tabIds[0]);
  chrome.tabs.onRemoved.emit(c.tabIds[0]);
  assert.equal(s.executor.currentControl().tabId, c.tabId);
  assert.equal(s.executor.currentControl().tabIds.includes(c.tabIds[0]), false);
  assert.equal(s.executor.currentControl().tabIds.includes(2), false);
  await s.executor.release();
});

test('首个 open 在来源窗口旁创建真实 URL，任务 ID 不重新生成', async () => {
  const s = await fixture();
  const taskId = '11111111-1111-4111-8111-111111111111';
  await s.executor.createTask({
    sourceTabId: 1,
    url: 'https://example.com/start',
    taskId,
    windowId: 1,
  });
  assert.deepEqual(
    s.calls.find((c) => c.method === 'tabs.create'),
    {
      method: 'tabs.create',
      windowId: 1,
      index: 1,
      openerTabId: 1,
      url: 'https://example.com/start',
      active: true,
    },
  );
  assert.equal(s.executor.currentControl().sessionId, taskId);
  await s.command({ op: 'finalize', taskId, keep: [] });
  assert.deepEqual([...s.tabs.keys()], [1, 2]);
  assert.equal(s.groups.size, 0);
});
test('来源窗口不符时首个 open 不回退当前窗口', async () => {
  const s = await fixture();
  await assert.rejects(
    s.executor.createTask({
      sourceTabId: 1,
      url: 'https://example.com/start',
      taskId: crypto.randomUUID(),
      windowId: 8,
    }),
  );
  assert.equal(s.calls.filter((c) => c.method === 'tabs.create').length, 0);
});

test('borrowed user tab stays in its original group after stop, final reply, and recovery', async () => {
  for (const ending of ['stop', 'final', 'recovery', 'browser-restart']) {
    const s = await fixture();
    s.tabs.get(1).groupId = 77;
    s.groups.set(77, { id: 77, title: 'My research', color: 'blue' });
    await s.executor.useExistingTab({ tabId: 1, windowId: 1, url: s.tabs.get(1).url }, () => {});
    assert.equal(s.executor.currentGrant().id, 1);
    assert.equal(s.tabs.size, 2, 'adoption never opens another page');
    if (ending === 'final') await s.executor.completeTask();
    else if (ending === 'stop') await s.executor.release();
    else {
      if (ending === 'browser-restart')
        vi.spyOn(chrome.storage.session, 'get').mockResolvedValue({});
      vi.resetModules();
      const { recoverTasks } = await import('../../utils/automation/task-lifecycle');
      await recoverTasks();
      await s.executor.release();
    }
    assert.equal(s.tabs.get(1).groupId, 77);
    assert.deepEqual(s.groups.get(77), { id: 77, title: 'My research', color: 'blue' });
    assert.equal(s.tabs.size, 2);
  }
});

test('borrowed target stays pinned across focus changes, and only newly created tabs are cleaned', async () => {
  const s = await fixture();
  await s.executor.useExistingTab({ tabId: 1, windowId: 1, url: s.tabs.get(1).url }, () => {});
  s.tabs.get(1).active = false;
  s.tabs.get(2).active = true;
  chrome.tabs.onActivated.emit({ tabId: 2, windowId: 1 });
  assert.equal(s.executor.currentControl().tabId, 1);
  const next = await s.executor.execute(
    { op: 'new-tab', url: 'https://example.com/work' },
    Date.now() + 10000,
  );
  assert.notEqual(next.tabId, 1);
  await s.executor.execute({ op: 'switch-tab', tabId: 1 }, Date.now() + 10000);
  await s.executor.release();
  assert.ok(s.tabs.has(1) && s.tabs.has(2));
  assert.equal(s.tabs.get(1).groupId, -1);
  assert.equal(s.tabs.has(next.tabId), false);
});

test('close-tab lists and closes user tabs as well as tabs created by the task', async () => {
  const s = await fixture();
  const { loopActionSchema, loopMethods } = await import('../../utils/browser-loop');
  const { describeTools } = await import('../../utils/tool-catalog');
  const tool = describeTools(loopMethods).tools.find(({ name }) => name === 'close-tab');
  assert.deepEqual(tool.parameters.required, ['tabId']);
  assert.equal(loopActionSchema.safeParse({ method: 'close-tab', params: {} }).success, false);
  await s.executor.useExistingTab({ tabId: 1, windowId: 1, url: s.tabs.get(1).url }, () => {});
  const owned = await s.command({ op: 'new-tab', url: 'https://example.com/owned' });
  const { tabs } = await s.command({ op: 'tabs' });
  assert.deepEqual(
    tabs.map(({ id, closable }) => [id, closable]),
    [
      [1, true],
      [2, true],
      [owned.tabId, true],
    ],
  );
  await assert.rejects(
    s.command({ op: 'close-tab', tabId: 999 }),
    (e) => e.code === 'TAB_NOT_GRANTED',
  );
  assert.equal((await s.command({ op: 'close-tab', tabId: 2 })).closed, true);
  assert.equal(s.tabs.has(2), false);
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async (tabId) => {
    assert.equal(s.attached.has(tabId), false, 'selected tab was detached before removal');
    const groupId = s.tabs.get(tabId).groupId;
    await remove(tabId);
    chrome.tabs.onRemoved.emit(tabId);
    if (!s.groups.has(groupId)) chrome.tabGroups.onRemoved.emit({ id: groupId });
  };
  assert.deepEqual(await s.command({ op: 'close-tab', tabId: owned.tabId }), {
    closed: true,
    tabId: owned.tabId,
    selectedTabId: 1,
  });
  assert.deepEqual([...s.tabs.keys()], [1]);
  assert.equal(s.executor.currentGrant().id, 1);
  assert.equal((await s.command({ op: 'close-tab', tabId: 1 })).controlEnded, true);
  assert.equal(s.tabs.size, 0);
});

test('close-tab respects denied and read-only policies and rechecks a navigated tab', async () => {
  const s = await fixture();
  const { initializeSiteAccess, grantSiteAccess } = await import('../../utils/site-access');
  await initializeSiteAccess('tab-close-test');
  await grantSiteAccess('https://readonly.example', 'read-only', null);
  s.tabs.get(1).url = 'https://example.com/billing';
  s.tabs.get(2).url = 'https://readonly.example/draft';
  const listed = (await s.command({ op: 'tabs' })).tabs;
  assert.deepEqual(
    listed.map(({ id, closable }) => [id, closable]),
    [
      [1, false],
      [2, false],
    ],
  );
  assert.equal(listed[0].url, undefined);
  await assert.rejects(
    s.command({ op: 'close-tab', tabId: 1 }),
    (error) => error.code === 'BLOCKED_URL' && error.message === 'BLOCKED_URL',
  );
  await assert.rejects(
    s.command({ op: 'close-tab', tabId: 2 }),
    (error) => error.code === 'SITE_READ_ONLY',
  );

  s.tabs.get(1).url = 'https://example.com/ordinary';
  assert.equal((await s.command({ op: 'tabs' })).tabs[0].closable, true);
  s.tabs.get(1).url = 'https://example.com/billing';
  await assert.rejects(
    s.command({ op: 'close-tab', tabId: 1 }),
    (error) => error.code === 'BLOCKED_URL',
  );
  assert.deepEqual([...s.tabs.keys()], [1, 2]);
});

test('close-tab refuses a tab that started navigating after it was listed', async () => {
  const s = await fixture();
  const tab = s.tabs.get(1);
  const listTab = async () => (await s.command({ op: 'tabs' })).tabs.find((item) => item.id === 1);
  assert.equal((await listTab()).closable, true);

  tab.pendingUrl = 'https://example.com/next';
  assert.equal((await listTab()).closable, false);
  const remove = vi.spyOn(chrome.tabs, 'remove');
  await assert.rejects(
    s.command({ op: 'close-tab', tabId: 1 }),
    (error) => error.code === 'PAGE_LOADING',
  );
  assert.equal(remove.mock.calls.length, 0);
  assert.equal(s.tabs.get(1), tab);
});

test('close-tab accepts a moved tab explicitly and reports closing the last task tab', async () => {
  const s = await fixture();
  await s.start();
  const original = s.executor.currentControl().tabId;
  const moved = await s.command({ op: 'new-tab', url: 'https://example.com/moved' });
  await s.command({ op: 'switch-tab', tabId: original });
  s.tabs.get(moved.tabId).groupId = -1;
  assert.equal((await s.command({ op: 'close-tab', tabId: moved.tabId })).closed, true);
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async (tabId) => {
    const groupId = s.tabs.get(tabId).groupId;
    await remove(tabId);
    chrome.tabs.onRemoved.emit(tabId);
    chrome.tabGroups.onRemoved.emit({ id: groupId });
  };
  const { runBrowserRound } = await import('../../utils/browser-round');
  const result = await runBrowserRound(
    [{ method: 'close-tab', params: { tabId: original } }],
    (op, params) => s.command({ op, ...params }),
    () => {},
    'close-last',
  );
  assert.equal(result.mode, 'reading');
  assert.equal(result.failed, false);
  assert.deepEqual(result.results, [
    {
      method: 'close-tab',
      status: 'success',
      result: { closed: true, tabId: original, controlEnded: true },
    },
  ]);
  assert.equal(s.executor.currentControl(), null);
  assert.deepEqual([...s.tabs.keys()], [1, 2]);
});

test('borrowed selection reports a closed or moved page distinctly and opens nothing', async () => {
  const s = await fixture();
  const url = s.tabs.get(1).url;
  s.tabs.get(1).windowId = 2;
  await assert.rejects(
    s.executor.useExistingTab({ tabId: 1, windowId: 1, url }, () => {}),
    (e) => e.code === 'TAB_NOT_GRANTED' && /moved to another window/.test(e.message),
  );
  s.tabs.delete(1);
  await assert.rejects(
    s.executor.useExistingTab({ tabId: 1, windowId: 1, url }, () => {}),
    (e) => e.code === 'TAB_NOT_GRANTED' && /was closed/.test(e.message),
  );
  assert.equal(s.calls.filter((c) => c.method === 'tabs.create').length, 0);
  assert.equal(s.executor.currentControl(), null);
});

test('borrowed selection refuses navigation and never falls back to another active tab', async () => {
  const s = await fixture();
  await assert.rejects(
    s.executor.useExistingTab({ tabId: 1, windowId: 1, url: 'https://example.com/old' }, () => {}),
    (e) => e.code === 'PAGE_CHANGED',
  );
  await assert.rejects(
    s.executor.useExistingTab(
      { tabId: 1, windowId: 1, url: s.tabs.get(1).url, documentId: 'old-document' },
      () => {},
    ),
    (e) => e.code === 'PAGE_CHANGED',
  );
  await s.executor.useExistingTab({ tabId: 1, windowId: 1, url: s.tabs.get(1).url }, () => {});
  s.tabs.delete(1);
  chrome.tabs.onRemoved.emit(1);
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.tabs.has(2), true);
  await s.executor.release();
});

test.each(['target_closed', 'canceled_by_user'])(
  'involuntary debugger loss (%s) hands the open task tab back instead of closing it',
  async (reason) => {
    const s = await fixture();
    await s.start();
    const task = s.executor.currentControl();
    await s.command({ op: 'snapshot' }).catch(() => {});
    assert.ok(s.attached.has(task.tabId));
    chrome.debugger.onDetach.emit({ tabId: task.tabId }, reason);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(s.executor.currentControl(), null);
    assert.ok(s.tabs.has(task.tabId), 'still-open task tab must survive control loss');
    assert.equal(s.tabs.get(task.tabId).groupId, -1);
    assert.equal(s.groups.has(task.groupId), false);
    assert.equal(s.executor.lastControlEndReason(), reason);
  },
);

test('closing the task tab reports tab_closed; a replaced task still closes temporaries', async () => {
  const s = await fixture();
  await s.start();
  const first = s.executor.currentControl();
  chrome.tabs.onRemoved.emit(first.tabId);
  s.tabs.delete(first.tabId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.executor.lastControlEndReason(), 'tab_closed');
  await s.start();
  const second = s.executor.currentControl();
  await s.start(); // A new task replacing the old one is not a control loss.
  assert.equal(s.tabs.has(second.tabId), false);
});

test('dragging the task tab to another window reports tab_moved; a new task clears the cause', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  chrome.tabs.onDetached.emit(task.tabId, { oldWindowId: 1, oldPosition: 0 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.executor.currentControl(), null);
  assert.ok(s.tabs.has(task.tabId), 'a moved task tab is handed back, not closed');
  assert.equal(s.executor.lastControlEndReason(), 'tab_moved');
  await s.start();
  assert.equal(s.executor.lastControlEndReason(), undefined);
});

test('release after recovery ends (target_unavailable) hands the task tab back', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  await s.executor.release(true, false, 'target_unavailable');
  assert.equal(s.executor.currentControl(), null);
  assert.ok(s.tabs.has(task.tabId));
  assert.equal(s.tabs.get(task.tabId).groupId, -1);
});

test.each(['panel_stop', 'command_stop'])(
  'user Stop (%s) keeps the 0.18.0 behavior and closes the agent-owned task tab',
  async (reason) => {
    const s = await fixture();
    await s.start();
    const task = s.executor.currentControl();
    await s.executor.release(true, false, reason);
    assert.equal(s.executor.currentControl(), null);
    assert.equal(s.tabs.has(task.tabId), false);
  },
);

// #53: Chrome can close a fresh task tab's debugger session (target_closed) right
// after attach, for example when another extension embeds its frame as the page
// loads. Before any operation ran, the extension reattaches instead of ending.
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, ms = 3000) {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('Timed out waiting for condition');
    await settle(10);
  }
}
/** Chrome closes the debugger session during the next `count` attaches, at `method`. */
function detachDuringAttach(s, method, count = 1) {
  const send = chrome.debugger.sendCommand;
  let remaining = count;
  chrome.debugger.sendCommand = async (target, name, params) => {
    if (name === method && !target.sessionId && remaining > 0) {
      remaining--;
      s.attached.delete(target.tabId);
      chrome.debugger.onDetach.emit({ tabId: target.tabId }, 'target_closed');
      throw new Error('Debugger is not attached to the tab with id: ' + target.tabId);
    }
    return send(target, name, params);
  };
}

test('task start: a target_closed detach right after attach reattaches instead of ending control', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  assert.ok(s.attached.has(task.tabId));
  s.attached.delete(task.tabId);
  chrome.debugger.onDetach.emit({ tabId: task.tabId }, 'target_closed');
  // Control and the owned tab stay; the agent start is not refused.
  assert.equal(s.executor.currentControl()?.sessionId, task.sessionId);
  assert.ok(s.tabs.has(task.tabId));
  await waitFor(() => s.attached.has(task.tabId) && s.executor.currentGrant());
  assert.equal(s.executor.currentControl()?.sessionId, task.sessionId);
  assert.equal(s.tabs.get(task.tabId).groupId, task.groupId);
  await s.executor.release(false);
});

test('task start: a detach before the grant (during attach setup) is retried, not released', async () => {
  const s = await fixture();
  detachDuringAttach(s, 'Page.enable');
  await s.start();
  const task = s.executor.currentControl();
  assert.ok(task, 'createTask keeps control of the new tab');
  assert.ok(s.tabs.has(task.tabId));
  await waitFor(() => s.attached.has(task.tabId) && s.executor.currentGrant());
  assert.equal(s.executor.currentControl()?.sessionId, task.sessionId);
  await s.executor.release(false);
});

test('task start: a transient foreign-frame refusal is retried without a task turn', async () => {
  const s = await fixture();
  const attach = chrome.debugger.attach;
  let refusals = 1;
  chrome.debugger.attach = async (target, version) => {
    if (refusals-- > 0)
      throw new Error('Cannot access a chrome-extension:// URL of different extension');
    return attach(target, version);
  };
  await s.start();
  const task = s.executor.currentControl();
  assert.ok(task);
  await waitFor(() => s.attached.has(task.tabId) && s.executor.currentGrant());
  await s.executor.release(false);
});

test('task start: a refusal that outlasts the retries reports foreign_frame even via a page update', async () => {
  const s = await fixture();
  let refusals = 0;
  let task;
  chrome.debugger.attach = async () => {
    // After the third refusal the page finishes loading before the last timed
    // retry, so the final attach comes from refreshTaskTarget.
    if (++refusals === 3)
      setTimeout(() => {
        const tab = s.tabs.get(task.tabId);
        tab.status = 'complete';
        chrome.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab });
      }, 0);
    throw new Error('Cannot access a chrome-extension:// URL of different extension');
  };
  await s.start();
  task = s.executor.currentControl();
  assert.ok(task);
  await waitFor(() => !s.executor.currentControl(), 5000);
  assert.equal(refusals, 4, 'the first attach, two timed retries, then the page-update attach');
  assert.equal(s.executor.lastControlEndReason(), 'foreign_frame');
  assert.ok(s.tabs.has(task.tabId), 'involuntary loss hands the task tab back');
});

test('task start: Chrome Cancel before the grant ends control without another attach', async () => {
  const s = await fixture();
  const send = chrome.debugger.sendCommand;
  let canceled = false;
  chrome.debugger.sendCommand = async (target, name, params) => {
    if (name === 'Page.enable' && !target.sessionId && !canceled) {
      canceled = true;
      s.attached.delete(target.tabId);
      chrome.debugger.onDetach.emit({ tabId: target.tabId }, 'canceled_by_user');
      throw new Error('Debugger is not attached to the tab with id: ' + target.tabId);
    }
    return send(target, name, params);
  };
  const create = chrome.tabs.create;
  // An agent URL start: the new tab has no committed URL yet, so the first
  // attach comes from the page update (refreshTaskTarget), inside the start window.
  chrome.tabs.create = async (props) => {
    const tab = await create({ ...props, url: '', pendingUrl: props.url, status: 'loading' });
    s.tabs.get(tab.id).url = '';
    return tab;
  };
  await s.start();
  const task = s.executor.currentControl();
  assert.equal(s.executor.currentGrant(), null);
  const tab = s.tabs.get(task.tabId);
  Object.assign(tab, {
    url: 'https://example.com/task',
    pendingUrl: undefined,
    status: 'complete',
  });
  chrome.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab });
  await waitFor(() => !s.executor.currentControl());
  assert.ok(canceled);
  assert.equal(s.executor.lastControlEndReason(), 'canceled_by_user');
  assert.ok(s.tabs.has(task.tabId), 'Cancel hands the task tab back');
  const attaches = () => s.calls.filter((c) => c.method === 'Page.enable' && !c.sessionId).length;
  const before = attaches();
  await settle(1_200); // Longer than every start reattach delay.
  assert.equal(attaches(), before, 'Cancel is never followed by a silent reattach');
  assert.equal(s.attached.size, 0);
});

test('task start: bounded reattach; exhaustion reports target_closed and keeps the tab', async () => {
  const s = await fixture();
  detachDuringAttach(s, 'Emulation.setFocusEmulationEnabled', Infinity);
  await s.start();
  const task = s.executor.currentControl();
  assert.ok(task);
  await waitFor(() => !s.executor.currentControl(), 5000);
  assert.equal(s.executor.lastControlEndReason(), 'target_closed');
  assert.ok(s.tabs.has(task.tabId), 'involuntary loss hands the task tab back');
  const attaches = s.calls.filter((c) => c.method === 'Page.enable' && !c.sessionId).length;
  assert.equal(attaches, 4, 'the first attach plus three bounded retries');
});

test('the first operation ends the start window: later detaches use the task rules', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  await s.command({ op: 'snapshot' }).catch(() => {});
  chrome.debugger.onDetach.emit({ tabId: task.tabId }, 'target_closed');
  await settle(10);
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.executor.lastControlEndReason(), 'target_closed');
  assert.ok(s.tabs.has(task.tabId));
});

test('Chrome Cancel during a task start still ends control immediately', async () => {
  const s = await fixture();
  await s.start();
  const task = s.executor.currentControl();
  chrome.debugger.onDetach.emit({ tabId: task.tabId }, 'canceled_by_user');
  await settle(10);
  assert.equal(s.executor.currentControl(), null);
  assert.equal(s.executor.lastControlEndReason(), 'canceled_by_user');
});

test('open on a new tab: a detach before the grant suspends into recovery instead of target_refresh_failed', async () => {
  const s = await fixture();
  const suspended = vi.fn();
  s.executor.configureControlRecovery({
    enabled: () => true,
    onSuspended: suspended,
    onRevoked: () => {},
  });
  const create = chrome.tabs.create;
  // The new tab has no committed URL yet, so createTask cannot attach.
  chrome.tabs.create = async (props) => {
    const tab = await create({ ...props, url: '', pendingUrl: props.url, status: 'loading' });
    s.tabs.get(tab.id).url = '';
    return tab;
  };
  await s.start();
  const task = s.executor.currentControl();
  assert.equal(s.executor.currentGrant(), null);
  await s.command({ op: 'tabs' }); // The round's next operation ends the start window.
  detachDuringAttach(s, 'Page.enable');
  const tab = s.tabs.get(task.tabId);
  Object.assign(tab, {
    url: 'https://example.com/task',
    pendingUrl: undefined,
    status: 'complete',
  });
  chrome.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab });
  await waitFor(() => suspended.mock.calls.length > 0);
  await settle(10);
  assert.equal(s.executor.currentControl()?.sessionId, task.sessionId);
  assert.ok(s.executor.currentControlRecovery(), 'a recovery lease replaces the release');
  assert.ok(s.tabs.has(task.tabId));
  await s.executor.release(false);
});
