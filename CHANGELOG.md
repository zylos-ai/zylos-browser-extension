# Changelog

## [Unreleased]

### Added

- In-page sensitive-auth confirmation (#79): when the Agent hits an OTP or
  password field, a small card next to that field asks the owner, naming the
  site ("Allow Zylos to enter the one-time code on example.com?"), with Just
  this once / Allow this site (60 min, also covers passwords and keys,
  revocable) / Don't allow; source site, target site, target field and a
  value-free summary are under "Details". The running task waits for the
  answer (up to 2 minutes) and the Agent receives it in the same round, so no
  "continue" is needed. While the card is pending, the extension sends no
  Agent input to that tab. A decision counts only for a real press and click
  on the same card button, or Enter/Space on it, after the card has been fully
  visible for 600 ms; an early click restarts that wait (top-layer popover,
  IntersectionObserver v2 visibility and hit-test checks). The card works over
  a modal dialog; if the page tampers with it, the request ends as a denial;
  if the card or the target field leaves the page (removed, its dialog closes,
  the body is replaced) the request ends and the Agent is told to take a fresh
  look. A new owner message ends the wait without permission. Answering the
  sidebar prompt instead also answers the card. A one-time grant covers only
  that element on that page and is spent by one action; deny, timeout,
  navigation, a different element, Stop or the end of the task put it back to
  blocked; after a navigation the Agent is told to take a fresh look. A field
  or button from a different site than the task page gets a red card, blocked
  by default, with only an explicit "Allow once anyway" on the card (the
  sidebar still offers the frame's site, as before). Key presses into these
  fields are refused without a card. Clicks on buttons and links whose label
  looks like registration, ordering, payment or agreeing to terms need the
  same one-time confirmation (matching is heuristic; coordinate clicks and
  Enter key presses are not gated). If the card cannot render, the field stays
  refused with `SENSITIVE_INPUT`; the sidebar switches remain.

## [0.20.4] - 2026-12-18

Upgrade together with zylos-browser-remote 0.14.1 for task file downloads up to
500 MiB. With an older Remote, downloads over ~4 minutes are cancelled and
files over 128 MiB are refused.

### Added

- Large task downloads (OPENM-1133): a download continues while bytes keep
  arriving and ends after 60 s without data (120 s for a link's response to
  start), within a 15-minute `download-file` budget. Verified with 500 MiB
  files. Binary file content keeps the credential check, but `key=value` and
  `Bearer` forms count only with a token-length value. **Upgrade together with
  zylos-browser-remote's matching release**: with an older Remote, downloads
  over ~4 minutes are cancelled and files over 128 MiB are refused.
- Share one requested file download (any type) with the Agent during a panel or
  authorized Agent-started task without an extra prompt (OPENM-1133). Supported exports are
  same-origin direct links and buttons that create a Blob during the click.
  Extensionless links marked for download can use a single server-provided
  attachment filename, including UTF-8 names.
  Chrome keeps the download and Remote provides a task-scoped file.
  Remotes with chunked uploads (`upload-chunks-v1`) receive network captures,
  page-built Blob exports and link downloads as a bounded stream, up to the
  Remote-advertised maximum (default 500 MiB); older Remotes keep the
  single-message limit of about 5 MiB.
- Button-mode downloads also accept an attachment at the end of a redirect
  chain started by the click's same-origin main-frame request, even on another
  origin (for example GitHub archives redirected to codeload), when the final
  URL is an interactive site without credentials. Unrelated cross-origin
  responses are never captured.
- Button-mode capture applies the site rules to every captured response URL,
  same-origin ones included, so denied paths such as `/billing/...` on an
  interactive origin are never delivered. A second file that arrives before
  capture stops makes the click ambiguous; nothing is delivered. A file without
  a declared size is reported as larger than the limit, not by a partial byte
  count. A completed upload that is not delivered is discarded on Remote at once when
  delivery is refused, and otherwise at the latest when the task ends (or after
  Remote's 10-minute unclaimed TTL).
  A debugger detach during the command ends it with `STOPPED` (nothing shared).
- Button-mode downloads end early: `DOWNLOAD_NOT_STARTED` about 5 s after a
  click that starts no request, attachment or page-built file (about 20 s
  after the last request ends), instead of waiting 150 s; pending requests
  still get the full wait. `DOWNLOAD_NEW_TAB` about 1 s after the control opens
  a new tab (for example a `target="_blank"` form), which cannot be captured;
  such a tab is closed at once while still blank, cancelling its request so
  the browser does not save a copy.
- Button-mode downloads capture exports that open in a new tab
  (`target="_blank"` forms, `formtarget`, `<base target>`, script
  `form.submit()`, `<a target="_blank">`): during interception the page keeps
  that one same-origin submission in the current tab for the agent's click
  (within 10 s, once) and restores the attribute at once. If the response is
  not a file, the navigation is aborted and the page stays unchanged
  (`DOWNLOAD_NOT_FILE`). `window.open` and other cases keep `DOWNLOAD_NEW_TAB`.
- Network captures no longer treat an encoded `Content-Length` (gzip etc.) as
  the decoded size; such attachments (for example the BLS xlsx export) failed
  with `DOWNLOAD_UNAVAILABLE`.
- Link-mode downloads report a redirect as `DOWNLOAD_REDIRECTED` without
  reading its target.

## [0.20.3] - 2026-12-11

### Added

- Click and copy (#67): when a task clicks a page's copy button, the Agent
  receives the copied text. Values that look like passwords, keys or codes are
  withheld from the result.
- Network observation (#67): an opt-in setting, "Allow Agent to observe
  network requests", lets a task read the page's network responses, for
  example to find links in paginated JSON. Off by default.
- Protected values are filtered out of browser task results (#67).
- Let the owner allow the Agent to fill passwords, keys and one-time codes
  (#68). This is a credential-entry permission for one exact origin, separate
  from site rules and with its own expiry (1 day, 7 days, 30 days or
  long-term). It takes effect only while that origin's site rule allows
  actions; domain and pattern rules cannot grant it. Revoking a custom site
  rule falls back to the default rule, which usually allows actions, so the
  permission keeps working; a read-only rule pauses it (the sidebar marks it
  "site is read-only, not in effect") and a blocked rule refuses it. Revoke the
  credential-entry permission itself to stop password filling. Off by default and settable only from the
  extension UI (sidebar request card, current-site bar, settings page). The
  separate OTP checkbox on rules is gone; earlier OTP-only rules keep working
  as saved. Secrets are written into the authorized field after the same
  last-moment check as ordinary typing. Read-back values stay masked, key
  presses into these fields stay refused, and entered values are kept only in
  worker memory for ten minutes to redact detailed diagnostics. The Agent
  instructions name the allowed origins; elsewhere these fields still return
  `SENSITIVE_INPUT`.
- When a task's fill/type is refused on a password, key or one-time-code
  field, the sidebar shows a compact request card for the refused frame's exact
  origin: "Allow 1 day", "7 days", "Long-term" or "Don't allow" (#68). Nothing
  is granted until the owner clicks. The Agent learns the decision in its next
  result. Blocked and read-only refusals keep the existing quick Allow-actions
  grant.
- A × on the sidebar's current-site permission bar hides it; the "Show current
  site permissions in the sidebar" preference brings it back. Prompts a task
  needs (refused fields, blocked or read-only sites) still appear while
  hidden.

### Changed

- The sidebar no longer shows the current-site bar when the site simply uses
  the default rule that allows actions (#67).
- Allowing a refused password fill from the sidebar keeps the running task so
  the Agent can retry; narrowing access still stops it first (#68).
- The "Allow actions" hint no longer claims password and verification-code
  protections always apply.

## [0.20.2] - 2026-12-09

### Added

- Manage the active site’s access from the sidebar (#64, #65). Apply read-only
  access or allow actions for one day or until revoked. See the saved duration
  and expiry. A block saved from the sidebar remains active until changed.
- During a requested task, the paired Agent can list and select ordinary tabs
  across normal windows in the connected Chrome profile and close tabs on
  sites that allow actions (#65). Site permissions are rechecked before
  closing a tab. Read-only, denied and still-navigating tabs are protected.

## [0.20.1] - 2026-12-07

### Added

- Pause accepting Agent tasks from the side panel (#62). A pause/play icon
  button in the header stops the current Agent operation and rejects new Agent
  tasks while keeping the connection. The paused state persists and never
  resumes on its own; a single notice explains it.

### Changed

- "Disconnect" menu copy now says it disconnects and signs out this browser
  (#61).

## [0.20.0] - 2026-12-01

Requires Chrome 140 or later. Pairs with zylos-browser-remote 0.14.0: resuming
the previous task page (`agent-task-page-v1`) needs both sides, and the relay
reports `TASK_START_CONTROL_LOST` as a definite "did not start". Older relays
keep working without task-page starts. Manual installs from the GitHub zip keep
the fixed extension ID `fedaknpgpclnololpbanedpbhlfdbhlp`.

### Added

- Owner-allowed one-time codes (#54). When adding an "Allow actions" site rule,
  the owner can tick "Let the Agent enter one-time codes (OTP) on this site". It
  is off by default, only available on expiring rules, and only the extension
  panel can turn it on. The Agent may then fill OTP fields on that site with a
  code the owner made available to it. Password fields always stay user-only.
  Entered codes are redacted from detailed diagnostics and each entry is listed
  in the local site access history (origin only).
- Resume the previous task's page (#55). Agent tasks started for a conversation
  remember the few tabs they operated (tab, document, URL, title), newest first.
  A later "continue" can resume the last operated page, or a page the user
  names, after the user has switched to another tab: same document, unsaved
  form input kept, no reload, no new tab or tab group, and the user's current
  tab is left alone. A closed, reloaded or navigated page, a restricted page or
  a site-rule denial is refused with a specific reason so the Agent asks the
  user. Negotiated as `agent-task-page-v1` (`task.pages`, `task.start` with
  `target: "task-page"`); needs a matching zylos-browser-remote release. The
  record lives only in session storage and is cleared when "Allow Agent to
  start tasks" is turned off or expires, including expiry while the worker
  was asleep.

### Changed

- Plain text inputs that clearly ask for a verification code (OTP/2FA/MFA,
  "verification code", 验证码, or a numeric 4-8 character "code" field) are now
  protected like `autocomplete="one-time-code"` fields: the Agent cannot fill
  them unless the owner allowed OTP entry for the site, and their values are
  redacted in page observations. Previously only the Agent instructions stopped
  this (#54). Explicit OTP keywords decide on their own; promo, postal, invite,
  card, PIN and similar words only exclude the generic "code" rule. Image
  captcha fields are not treated as OTP; SMS/phone captcha fields (短信验证码,
  smsCaptcha) are.

### Fixed

- Agent URL starts no longer fail with `TASK_START_REVOKED` when Chrome closes
  the new task tab's debugger session right after attaching (`target_closed`,
  for example when another extension embeds its iframe as the page loads, #53).
  Before the first browser operation the extension keeps control and the tab
  and reattaches up to three times. If that still fails, the start reports
  `TASK_START_CONTROL_LOST` instead of a browser-user refusal.
- A detach that lands while a new tab is still being attached (for example
  right after `open` created the task tab) now gets the same recovery as the
  current tab instead of ending the task with `target_refresh_failed`.

## [0.19.0] - 2026-11-27

Requires Chrome 140 or later. Pairs with zylos-browser-remote 0.13.0: starting
a task on the current tab and follow-up replies (`agent-task-append-v1`,
zylos-ai/zylos-browser-remote#7) need both sides. Older relays keep working
with URL starts only and never send follow-ups. Manual installs from the GitHub
zip keep the fixed extension ID `fedaknpgpclnololpbanedpbhlfdbhlp`.

### Added

- Rename this browser from the connection menu (#34). The new name is saved in
  OpenMax Workspace and sent to the relay, so the Agent sees it. An empty name,
  a connection that is still being prepared, and Workspace errors (revoked
  connection, expired sign-in, rate limit, unreachable) each show a clear
  message, and the old name is kept.
- The popup shows this connection as "name · first 8 characters of the
  connection ID", the same label the Agent sees, so you can match a browser to
  the Agent's connection list (#34).
- When you connect, the name step suggests adding the computer and Chrome
  profile (for example "Mac mini · Work"). The default name is pre-filled and
  can be kept with one click. Switching Agents keeps the name you already chose.
- The extension tells the relay a platform hint: OS, CPU architecture and
  browser major version, for example "macOS · arm64 · Chrome 142". It is sent
  as an optional `platform` field in `hello`; older relays ignore it. The popup
  shows the same hint under the connection name. It comes only from
  `chrome.runtime.getPlatformInfo()` and the user agent, so no new permission
  is needed. It does not include the computer name, Chrome profile or account.
- An Agent starting a task from another chat can work on the tab you are
  viewing instead of always opening a new tab (#43). `task.start` accepts
  `target: "current-tab"` and the extension advertises
  `agent-task-current-tab-v1`. The active tab of the focused normal window is
  pinned (tab, window, URL and document) when the start arrives, exactly like a
  side panel message, and the task appears in the side panel as "Started by
  Agent". No extra confirmation is shown; the existing protections stay: the
  "Allow Agent to start tasks" setting, site access rules, restricted pages
  (browser pages, Chrome Web Store, private windows) and Stop. A refused tab is
  reported to the Agent with a specific reason (`TASK_START_NO_TAB`,
  `TASK_START_PAGE_RESTRICTED`, `TASK_START_SITE_DENIED`,
  `TASK_START_PAGE_NOT_READY`, `TASK_START_TAB_CLOSED`,
  `TASK_START_PAGE_CHANGED`) and never replaced by a new tab. URL starts are
  unchanged.
- Follow-up replies to an ended task (zylos-ai/zylos-browser-remote#7): the
  Agent can add a result to a task it already answered (done/blocked), for
  example after a background review finishes. It appears as a new Agent message
  labelled "Follow-up" with the task it belongs to, rendered like other replies
  (text only, no action buttons), and is saved in the chat history. Allowed up to
  24 hours after the task ended and at most 20 times per task; stopped,
  interrupted, running and cleared tasks are refused. If the side panel is
  closed, the message is marked unread and the toolbar badge shows the count
  until the panel is opened. Negotiated as `agent-task-append-v1`.

### Changed

- Taking over a shared page now says whether it was closed, moved to another
  window, or is restricted, instead of one combined message.

### Fixed

- GitHub release zips always carry the fixed extension ID
  `fedaknpgpclnololpbanedpbhlfdbhlp` again (OPENM-1548). 0.18.1 and 0.18.2 were
  packaged without the manifest `key`, so manual installs got a folder-derived
  ID and OpenMax Workspace sign-in failed with "This sign-in request isn't
  valid". Packaging is now explicit: `npm run zip:github` (also `npm run zip`)
  adds the key and fails unless the zip's ID is the fixed one;
  `npm run zip:store` builds the Chrome Web Store upload without it.
- The tab preview shows "Needs follow-up" when the Agent reports a blocker or
  asks the user for a decision.
- "No public address" connection failures no longer always say the Agent was
  notified (zylos-ai/zylos-openmax#313). With an OpenMax release that reports
  `BROWSER_PUBLIC_URL_MISSING`, the message says whether the setup reminder was
  queued for the Agent or could not be sent, and what to do next in each case.
  Older OpenMax versions get a neutral message that asks you to have the Agent
  set `AGENT_PUBLIC_BASE_URL`.

## [0.18.2] - 2026-11-25

Requires Chrome 140 or later. Pairs with zylos-browser-remote 0.12.0.

### Changed

- Minimum Chrome version is now 140 (was 125). The extension restricts
  `chrome.storage.local` (relay key, Workspace tokens, chat history) to trusted
  extension contexts with `setAccessLevel`, which `storage.local` only supports
  from Chrome 140. On older Chrome, 0.18.1 failed to start with
  "chrome.storage.local.setAccessLevel is not a function"; Chrome now refuses to
  install the extension there instead, so users must update Chrome.

## [0.18.1] - 2026-11-24

Upgrade notes: upgrade together with zylos-browser-remote 0.12.0 (end reasons, browser name, execution deadline and multi-session Core support need both sides). Older relays keep working but ignore the new fields.

### Added

- Startup timing marks in diagnostics (#31): worker boot steps (diagnostics,
  task recovery, storage read, config, Workspace sign-in restore, boot complete,
  first relay open/ready) and side panel first render / first state, as
  milestone names and elapsed milliseconds only. Marks taken before diagnostics
  are enabled are kept for the worker's lifetime and added when you turn
  diagnostics on, so a slow first load can still be exported.
- The relay is told this browser's OpenMax Workspace name (#34): an optional
  `browserName` in `hello` for Workspace connections, and a `browser-name`
  frame after a rename. Older relays ignore both.

### Fixed

- The payment-provider and banking keyword rules now match only the site and
  path, not the query or fragment. A LinkedIn people search for "stripe" or
  "bank" is no longer treated as a restricted page. Payment and bank sites stay
  denied, and the other default URL rules (billing, account security,
  credentials and others) still match the full URL, so hash routes such as
  `/#/billing` and query routes such as `?route=checkout/checkout` stay denied.
  Custom rules already matched hosts only and are unchanged.
- Fill, type and keypress check only the top frame and the frame that holds
  focus (through iframe, frame, object or embed), instead of every frame in the
  page. A hidden third-party frame such as
  js.stripe.com no longer blocks typing into the page; typing into a restricted
  frame (for example a Stripe card field) is still blocked.
- When the current page cannot be read, the Agent is told whether it is still
  navigating or restricted, and by which rule.
- Batch `open` no longer hangs with the Relay stuck on `DECISION_BUSY`
  (OPENM-1425): page settling is capped at 10s, popup adoption steps at 3s
  each, and a round watchdog (action budgets + 15s per action + 120s) cancels
  a round that never reports, returning `OPERATION_CANCELLED` to the Agent.
- A task whose first request gets no Agent progress within 5 minutes now ends
  with "Agent not responding" instead of showing "Connecting" forever (#32).
  A "New task" divider separates tasks in the panel.
- Losing browser control involuntarily (debugger detached, Chrome's Cancel
  bar, recovery expired or failed, a password-manager frame, the task tab
  moved to another window) no longer closes the task tab: it is ungrouped and
  handed back. A user Stop still closes agent-owned tabs as before (borrowed
  tabs are only ungrouped). `agent-turn-end` now carries a top-level `reason`
  for interrupted and stopped tasks (`user_stop` for Stop) so the Agent
  learns why (#33).
- When another extension's frame (for example a password manager's inline
  menu) makes Chrome drop control, the Agent is now told after recovery that the
  page may have changed (a dialog may have closed), and remaining batched
  actions wait for a fresh decision instead of running on the old plan. If
  this happens while focusing a field for `fill`/`type`, the text is not
  typed (#30).
- Readable messages for the relay's `AGENT_SESSION_NOT_RUNNING` and
  `SESSION_GROUP_UNMAPPED` codes, in task notices and message delivery errors.

### Known limitations

- The 5-minute rule also ends tasks whose Agent is alive but sends no activity
  in time: the Agent is busy in another session, the task was started by the
  Agent itself, or the Remote is too old to send activity events. A late
  decision is then answered with `STALE_DECISION`. The real fix is a Relay
  "queued but not yet picked up" signal (follow-up).

## [0.18.0] - 2026-11-21

Upgrade notes: Agents must run zylos-openmax 2.36.0 or later. With an older openmax the Agent times out while preparing the connection and the extension shows a hint to upgrade it. zylos-browser-remote 0.11.2 or later is also recommended; openmax upgrades it automatically when you connect.

### Added

- One-click connect from OpenMax Workspace. Sign in to OpenMax Workspace from
  the sidebar, pick one of your Agents (online, offline or unknown status is
  shown; first-time Agents ask for confirmation) and name this browser. The
  extension waits for the Agent to prepare the connection (up to 5 minutes on
  first use, while the Agent installs or upgrades browser-remote), then fills in
  the relay URL and Key for you. You can cancel while preparing, switch to
  another Agent, reconnect after a Key is revoked or rebound, or disconnect and
  revoke. Known Agent-side problems (browser-remote too old, no public address)
  are shown as specific messages.
- Signing out clears the local Workspace tokens and the Workspace-provided relay
  connection, then revokes the session on the server. Manual relay URL + Key
  setups keep working and are never touched by Workspace mode.
- A Key change (switching Agent, reconnecting with a new Key) resets what was
  bound to the previous connection: custom site rules, the Agent-start grant,
  compatibility mode and diagnostics consent, the same as changing the manual
  Key. New `identity` permission for the Workspace sign-in.

### Security

- Workspace sign-in uses OAuth with PKCE; tokens stay in the extension's local
  storage and are refreshed one at a time. A sign-out, revoke or Agent switch
  that lands while a Key is being written clears that Key, and a stale Key left
  by a restarted service worker is removed.
- Release builds accept Workspace relays only over `wss://`; `ws://` loopback
  relays are allowed only in development and test builds.

## [0.17.8] - 2026-11-20

### Fixed

- Remote browser control no longer breaks for good when another extension embeds
  its own page in the tab, as Surfingkeys does with its frontend iframe. Chrome
  refuses `chrome.debugger` on such a tab ("Cannot access a chrome-extension://
  URL of different extension") and detaches with `target_closed` when the frame
  appears after attach. A refused first attach (for example `use-current-tab`)
  now enters the existing control recovery instead of failing with an opaque
  `BROWSER_ERROR`, and a `recover-control` without removal that Chrome refuses
  for the same reason re-arms the recovery under a new `recoveryId` instead of
  ending the task. The Agent can then inspect and explicitly select the foreign
  iframe for removal through the existing consent path; nothing is removed
  without that selection. Without recovery the error is reported as
  `FOREIGN_FRAME_PRESENT` with guidance.

## [0.17.7] - 2026-11-19

Requires zylos-browser-remote 0.11.2 or later for a complete fix of zylos-browser-remote#29 (upgrade both together).

### Fixed

- An Agent task no longer hangs forever when a page re-renders after a click
  and the next `observe`/`find`/`read-page` never returns
  (zylos-browser-remote#29). Agent actions without a caller deadline now get
  a bounded budget (60s for observe/screenshot/snapshot/wait-for-page and other
  actions, 30s for read-page) and a hung Chrome call ends as an
  `OPERATION_TIMEOUT` round result, so the Agent decides the next step. A hung
  debugger attach no longer blocks the attachment queue: it times out after
  30s and the target is dropped so the next operation re-attaches cleanly.
  Explicit deadlines keep `COMMAND_EXPIRED`.
- The Agent can set an optional action-level `timeoutMs` (integer,
  1000–300000 ms) to replace the default budget for one action it expects to be
  slow. Out-of-range or non-integer values are rejected with `BAD_DECISION`
  rather than clamped; it is refused for recover-control,
  inspect-recovery-frames, use-current-tab and findings actions and never
  changes explicit deadlines. The Agent guides now say to re-observe after
  `OPERATION_TIMEOUT`, retry a step that timed out twice once with a larger
  `timeoutMs`, then reply blocked instead of repeating it.
- Pairs with zylos-browser-remote PR #30: the extension handles `agent-cancel`
  by abandoning the executing decision and sending a fresh request carrying
  `OPERATION_CANCELLED` (unknown or stale IDs are a no-op), and accepts a
  `done`/`blocked` decision for the still-executing request ID to end the turn
  instead of returning `DECISION_CONFLICT`. A `done`/`blocked` for a request the
  Relay already cancelled (the Agent's caller was killed) is accepted while its
  follow-up request is still pending. Both paths still require the latest owner
  input and apply the research-coverage gate. Older Relays never send these;
  upgrade together with Remote PR #30.
- After a timed-out operation on a busy page the extension could not re-attach
  to its own tab ("Another debugger is already attached"). Abandoning a target
  no longer waits on in-page cursor cleanup before detaching, and re-attaching
  reclaims only the extension's own stale debugger session; a foreign debugger
  is never detached.

## [0.17.6] - 2026-11-12

No Remote protocol change required; `agent-task-start-v1` negotiation is unchanged.
Validated with Remote 0.10.6.

### Changed

- "Allow Agent to start tasks" now persists across MV3 worker and browser
  restarts. Enabling it offers the site-rule durations — one day, seven days
  (default), 30 days or until turned off — and Settings shows the expiry with a
  quick revoke. The grant is stored locally, bound to the Relay URL and keyId
  (no Key material), and restored only while unexpired and matching. Expiry
  revokes exactly like turning it off, stopping an Agent-started task; long
  grants re-arm without early expiry and a clock moved before the grant revokes
  it. Changing the Relay URL, Key or connection switch clears it. Stop still
  ends only the current task without revoking the grant.

## [0.17.5] - 2026-11-10

No Remote protocol change required; validated with Remote 0.10.5.

### Added

- Owner-managed site rules in Settings, with denied, read-only or interactive
  access, one-day/seven-day/30-day or permanent duration and immediate revoke controls.
  Former billing/security blocks become editable default-deny settings, with no
  separate hardcoded runtime block. Custom exact-origin, domain, subdomain
  wildcard and bounded domain-regex rules override defaults newest-first.
  Multiple matching defaults use the most restrictive mode. Rules are bound to
  the configured connection and are cleared when its recipient changes.
- Origin-only local permission/access history (up to 200 events for seven days).
  Read-only grants permit navigation, page reading, screenshots and scrolling,
  while refusing clicks, input, submissions, history navigation and recovery.
  Frame permissions and parent restrictions are checked during execution.
- Refuse whole-page screenshots when a known restricted child frame lacks access.
- Convert viewport points to document CSS coordinates for node hit tests after
  scrolling, while keeping native pointer events in viewport coordinates.
- Refuse text insertion when any known frame restricts input, including a sibling
  of the target. Screen canonical navigation URLs as well as raw URL strings.
- Resolve cross-process iframe hits before coordinate input and check the embedded
  subtree. Normalize trailing DNS dots for access-rule matching. Require a label
  boundary after regex wildcard prefixes.
- Restore saved rules independently and merge default settings by stable id.
  Clock rollback preserves restrictions; damaged restrictions pause automation
  until the owner explicitly resets access rules in the panel.

## [0.17.4] - 2026-11-04

No Remote protocol change required. Remote 0.10.5 provides the companion Agent
discovery and proactive-start guidance.

### Fixed

- Mark page text as main-frame-only, with child-frame contents not read and
  detected frame counts reported as a lower bound, including when zero.
  Keep extraction-budget limits separate from frame coverage.
- Guide the Agent to inspect allowed frames when needed and to act on explicit
  page-operation requests, while preserving denied-read and authorization
  boundaries. No CDP or frame-input execution changes.

## [0.17.3] - 2026-10-29

No Remote change required; works with Zylos Browser Remote 0.10.3.

### Changed

- Side panel messages now attach only the current tab's URL and title
  (OPENM-843). The page viewport and heading outline are no longer sent; the
  Agent reads page text on demand with `read-page` and the message's
  `contextId`. A one-character probe still checks the page is readable and pins
  its `contentVersion`; no page text from it is sent.

## [0.17.2] - 2026-10-24

Pairs with Zylos Browser Remote 0.10.3. Deploy Remote 0.10.3 before loading
extension 0.17.2 to enable Agent task starts, expanded recovery negotiation,
complete transport diagnostic metadata and build identity reporting.

Compatibility mode remains default-off. Cross-site recovery, repeated frame
reinjection and long-running reliability are not yet comprehensively validated.
Recovery cannot resume tasks across extension worker, browser or Remote restarts.
Timer delays are diagnostic evidence, not proof of operating-system sleep.

### Tests

- Verify 34 minutes of regular inbound heartbeats emit no watchdog timer logs,
  while an on-time heartbeat timeout retains timing evidence. The watchdog resets
  on inbound traffic; it is not a periodic success log.

### Added

- Record bounded transport timer deadlines, actual firing times, scheduling delay,
  last inbound/outbound ages, worker uptime, connection generation, recovery stages
  and panel visibility in consented metadata diagnostics. Existing worker-start
  events identify worker restarts. No page content, input values or credentials are
  captured; a scheduling delay alone does not prove operating-system sleep.
- Preserve categorized resume rejection reasons when supplied by Remote. Full
  remote retrieval of these new metadata fields requires the companion Remote
  0.10.3 diagnostics update; local diagnostic exports retain them independently.
- Add a default-off persistent extension compatibility setting. It allows removal
  of inspected, revalidated foreign extension frames only during recovery of the
  controlled task. Normal reconnects and task completion preserve the preference;
  changing the connection identity clears it, and disabling revokes active removal.
- In compatibility mode, separate input preparation from text dispatch so a
  focus-time detach can recover before sending text once. Revalidate the original
  document, node, value and caret; never replay uncertain text input.
- Allow a connected Agent to start a task with explicit, revocable permission for
  the current worker session. Starts use new task tabs, negotiated support and a
  bounded request-ID ledger; duplicate or uncertain requests never repeat effects.
- Retain the latest consented fault snapshot for up to 24 hours in memory, bounded
  to 2 MiB. Live detailed capture still ends after 10 minutes. Export, explicit
  clear and one-time sharing remain separate from metadata diagnostics.

### Fixed

- Report the installed manifest version in the connection handshake and tool
  catalog instead of a hardcoded version. Include validated build identity in
  the handshake when available; omit unknown build fields.
- Wait for an Agent-started task page to become readable before its first context.
- Preserve recovery scan scope across transport interruption, reject incomplete
  child-frame probes and record each probe outcome. Keep detailed fault exports
  compatible with the existing Remote schema.
- Detect silent relay loss after 60 seconds without valid inbound traffic, fence
  late socket callbacks and preserve the existing bounded task recovery deadline.
- Discover selected foreign extension iframe candidates in closed shadow roots
  only after negotiating support. Older Remote versions retain open-root scans;
  original-document checks, one-use removal and no input replay remain enforced.

## [0.17.1] - 2026-10-21

Pairs with Zylos Browser Remote 0.10.2. Update Remote before reloading the
extension to enable negotiated recovery and selected iframe removal.

### Changed

- Download a fresh diagnostic snapshot directly. Keep raw JSON and hashes in
  optional collapsible details, show an accurate empty-log state, and preserve
  explicit consent and recipient disclosure for each prepared sharing snapshot.

- Add negotiated recovery-only inspection of foreign extension iframe candidates.
  Explicit Agent selection can remove selected saved nodes once before recovery,
  with original-document checks, one-use authorization, bounded isolated-world
  scans and no input replay. Report possible removal on interrupted attempts;
  reinjected frames are not automatically removed again.

- Restore nested child-frame sessions during control recovery, and fence delayed
  initialization after consent revocation. Verify missing task groups separately
  from styling failures and record bounded cleanup timeout/failure diagnostics.
- Permit a later independent disconnect to request recovery after a successful
  attempt, with a maximum of three attempts per task and two in any 30 seconds.
  Each disconnect retains its single-use token and failure remains terminal.

- Revalidate the original editable element after input preview and select text
  immediately before the single fill insertion. Preserve native debugger errors
  and fail before input when focus, editability or element identity changes.
- Keep snapshot results from available frames when an explicitly unavailable
  child frame or its layout disappears; mark partial output and discard that
  frame's refs. Root/control/scope failures still propagate.
- Treat task-group presentation updates as best effort. Clear removed group
  references while preserving an authorized borrowed tab; never regroup tabs
  removed from an owned task's scope.
- Negotiate bounded Agent-directed control recovery for eligible parent
  `target_closed` events in the same live task. Pause for at most 120 seconds,
  allow one explicit recovery attempt with a 10-second budget, and return fresh
  observations without replaying prior input. Stop, cancellation, scope loss,
  expiry and unsuccessful recovery terminate; persistent browser restrictions
  are not bypassed.

- Combine detailed capture, bounded CDP/iframe diagnostics and one-time sharing
  in a schema-2 incident bundle. Record exact task/action correlations, runtime
  at the trigger, limited non-value page state and explicit capture gaps for
  debugger detach, control loss and operation errors. Preserve the reviewed
  snapshot and hash; Remote transport evidence remains a separate companion.
  Diagnostics alone do not trigger recovery, replay actions or infer a root cause.

- Add separate, explicit one-time sharing of a prepared detailed diagnostic file with the configured Remote over WSS. Grants expire within two minutes and are revoked on disconnect, capture disable or configuration changes. Viewing file details is optional; explicit sharing consent remains required.

- Add a separate, default-off detailed local capture for extension console text
  and Error stacks. Keep at most ten minutes, 1 MiB and 1,000 events in worker
  memory; clear on disable, expiry, connection changes or worker restart.
  Download a fresh JSON file directly with a SHA-256 identifier, with optional
  collapsible file details.
  Preserve the existing safe Remote diagnostics contract: detailed logs are
  never automatically shared or exposed through diagnostics.get.

- Show successful reconnection in the existing connection status for three
  seconds, then return to Connected. Keep offline/reconnecting notices visible
  and guard delayed dismissal against newer recovery states and panel reopening.

- Give viewport and document-text extraction independent elapsed-time budgets,
  so a slow overview does not consume the following document read's allowance.
  Make DOM content tests use a controlled clock and explicitly test timeout
  truncation without relaxing form/editor privacy assertions.

- Negotiate `task-resume-v1` to preserve a live task across temporary transport
  loss for at most two minutes. Reconcile runtime/task/request identity and
  acknowledge queued request, owner-input and terminal frames without replaying
  browser actions. Pause new operations until reconnection and keep started
  operation results. Show localized recovery state and durable failure notices.
  Stop, control revocation, configuration changes and process restarts cannot
  revive the old task. Requires a compatible Remote.

- Preserve completed research-operation receipts when a later browser action loses
  control, and include research operations in the diagnostic event stream.
- Mark mid-task diagnostic capture as partial while retaining local task correlation;
  distinguish consent-revision and queued-command cancellation checks.
- Synchronize the authoritative plugin protocol and development documentation.

- End active browser work consistently when control is revoked. Preserve bounded
  completed, uncertain and not-executed action receipts in the interrupted
  terminal response instead of discarding prior successes or requesting another
  decision that could implicitly reattach. New user input is required to begin
  another task; actions are never replayed by this recovery path.

- Add an owner-controlled diagnostic sharing switch, disabled by default. The
  connected agent can retrieve task, operation, control, transport and runtime
  metadata with local task/operation correlation through `diagnostics-v2`.
- Keep at most 1,000 events, 256 KiB and 30 minutes in session storage. Return
  the actual manifest version, filtered snapshot pages, capture epoch, restart,
  overflow and storage-health information without claiming complete raw logs.
- Observe background and sidepanel errors, rejections and console severity
  without collecting console arguments, exception messages/stacks or page data.
- Serialize consent and recipient changes, clear on disable, reject stale
  queued events and revoke sharing before saving a different relay or key.

### Limits

- Selected iframe removal scans the original root document and open shadow roots,
  not closed shadow roots or embedded documents. It may affect other extension
  UI; detection does not establish the cause of a disconnect. Removal is not
  rolled back when recovery fails, and Stop cannot retract an already-authorized
  in-flight mutation. Persistent restrictions or reinjection may still end tasks.
- Recovery does not survive a worker or Remote process restart. Diagnostic
  capture is bounded and partial; no complete DevTools recording is claimed.

## [0.17.0] - 2026-10-09

Pairs with Zylos Browser Remote 0.10.0; Remote needs no update.

### Changed

- The page context sent with a message is now an overview instead of the first
  6000 characters of page text. It contains what the owner currently sees and a
  heading outline of the whole page, so content scrolled into view is no longer
  lost behind navigation and page headers.
- The viewport digest lists visible text, headings, links, buttons and form
  field labels as `- role "name"` lines, matching the snapshot format, with
  scroll position and the remaining height below. It respects fixed headers and
  scroll-container clipping, and skips controls covered by dialogs. Form values
  are still omitted, and lines carry no action refs.
- The outline lists page headings with their offsets in the page text and marks
  the owner's current section. The Agent reads page text with read-page from
  offset 0, or jumps to a heading offset with the context's contentVersion.
- When the page context exceeds its size budget, deeper outline headings are
  removed first, then the outline tail, and the viewport last. Text is trimmed
  to fit at line boundaries instead of being halved.

### Upgrade notes

Questions about the visible part of a page can be answered from the first
request. Questions about the whole page now take one read-page round. Pages
without heading elements have an empty outline.

## [0.16.0] - 2026-09-30

Pairs with Zylos Browser Remote 0.10.0.

### Added

- Follow-up messages during an active task are sent immediately through Remote
  to C4. Decisions acknowledge the latest input before executing further actions.
- Expandable public Agent progress includes commentary, decision summaries and
  limited tool activity. History is stored locally with bounded retention.

### Changed

- Progress is expanded by default while a task runs and follows the latest user
  message. Completion collapses it; it can be opened again.
- An empty composer shows the stop button during a task. Entering text or adding
  an attachment switches it back to send. Follow-up status badges are removed.
- Tasks have no total-duration or decision-round limit, and browser actions no
  longer inherit a default execution deadline. Connection handshakes and bounded
  page-readiness checks retain their own timeouts.

### Fixed

- Closing the task's tab clears its preview and prevents late frames from
  restoring the closed preview.

### Upgrade notes

Update Remote to 0.10.0 before loading this extension to enable direct follow-up
input and public Agent history. Existing connection settings and local chat
history are retained when updating the same extension installation. Stopping a
task interrupts it; it does not create a resumable paused task.
