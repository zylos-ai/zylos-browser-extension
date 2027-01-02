# Zylos Browser Privacy Policy

Last updated: December 15, 2026.

This policy describes Zylos Browser, the Chrome extension maintained in the [zylos-ai/zylos-browser-extension project](https://github.com/zylos-ai/zylos-browser-extension). It includes the optional diagnostics feature in the current source; diagnostics requires a compatible extension and Remote build.

## How Zylos Browser works

Zylos Browser lets you chat with a Zylos Agent and request browser tasks. You configure the Relay URL and connection Key. The extension sends task-related information to that Relay and Agent. The extension does not provide a built-in hosted AI account or automatically route your conversations to a developer-operated AI service.

Your Relay operator, Agent operator, and any AI model or tool providers used by your Agent may process data under their own policies. Their identities depend on the services you configure; check those services before connecting.

## Information the extension handles

- **Connection settings and identifiers.** Your Relay URL, authentication Key, connection preferences, a randomly generated browser-installation identifier, and connection/task identifiers are used to authenticate and route requests. The installation identifier is not obtained from your Chrome account and is not your name or email address.
- **Browser name and platform hint.** For OpenMax Workspace connections, the browser name you choose is sent to your Relay. On every connection the extension also sends a coarse platform hint (operating system, CPU architecture, and browser name with major version, for example "macOS · arm64 · Chrome 142") so you and your Agent can tell several browsers apart. It does not include your computer name, Chrome profile name, or account.
- **Messages and files.** The messages you send, Agent replies, selected-text quotations, files you attach, and attachment metadata are used to carry out the conversation or task. Images may have small local previews.
- **Current-page context.** Sending a message normally includes the active page's title, URL, scroll position, the text, link addresses, button names and form-field labels currently visible in the window, and a list of the page's headings. The automatic extractor omits input and editable-field values. The Agent can request more of the page's text. Restricted pages may be unavailable.
- **Tab management.** During a task, the Agent may request a list of ordinary tabs in the connected Chrome profile. The list includes titles and URLs where site rules allow them. The Agent can close tabs on sites that allow actions as part of a requested task. Site rules also apply when it selects a tab for automation.
- **Browser-task observations.** For a requested task, the extension can read page text and accessibility/DOM information and capture screenshots. It can process navigation, element, viewport, and operation results so the Agent can decide the next step. Page observations can contain personal information that is visible on the page.
- **Click and copy.** During an authorized task, the extension can return text the clicked control writes to the clipboard. It observes the write initiated by that click, without reading the existing system clipboard. It checks password and one-time-code values it can inspect in the target frame when capturing and before returning text. The extension suppresses exact matches. It also suppresses a match of six or more characters when the copied text contains the protected value or is wholly contained in it. If the scan cannot complete, the extension withholds the copied text. Separately, outside the page, it withholds copied text that looks like a credential: bearer tokens, JWTs, `token=`/`api_key=`-style pairs, private-key blocks, and well-known key formats (for example `sk-…`, `ghp_…`, `glpat-…`, AWS `AKIA…`, Slack `xox…`, Google `AIza…`). Pattern checks cannot recognize every secret; an opaque key without a known prefix can still be returned. The in-page check cannot see values in other frames, in inaccessible closed shadow roots, or combined from several short code fields. The returned text goes to your configured Relay and Agent as a task result.
- **Task file downloads.** A panel task or an authorized Agent-started task can share one file of any type from an interactive task page without a separate prompt. For a direct link the extension makes one same-origin request with the page's credentials and saves the returned data as a browser download. For a supported button it temporarily observes the Blob created during the click. After Chrome confirms completion, the file name, type, size and complete contents of a file of any type go to the connected Relay and Agent, up to the Relay's advertised maximum (default 500 MiB) when it supports chunked uploads, otherwise up to 5,250,000 bytes (about 5 MiB). Files can contain private data and secrets, including hidden sheets or embedded content. The file type is not checked, and credential checks are limited and do not inspect compressed or encoded contents. Only request exports of data you intend to share. The extension does not read other downloads, local files or download history. The browser keeps the local download. Remote removes its temporary file at task end. Stopping or disconnecting cannot retract data already sent or erase other copies.
- **Optional network observation.** This feature is off by default and can only be enabled in extension Settings. When the Agent starts observation during a task on a site that allows actions, the extension tracks new same-origin, top-frame Fetch/XHR requests for the task tab. The Agent can request bounded metadata and selected JSON response fields. The extension filters recognized credential fields and values. It does not send request headers, query strings, request bodies, or entire response bodies through this feature. Chrome temporarily buffers eligible responses for on-demand reads. Stopping observation, ending the task, or turning off the setting clears the observation; your Relay and Agent may retain information already transmitted.
- **Task activity.** The extension keeps a bounded local activity history, such as operation names, timing, status, and short target hints. When supported by your Remote, it also receives public Agent progress messages and limited tool activity from the task's Agent session. Accepted decision summaries are included in this history. Hidden model reasoning is not collected for this display. During a task it also observes network request identifiers and timing to determine whether a page has finished loading; this readiness tracker does not retain request headers or response bodies. This supports browser-task execution, rather than general browsing analytics or a recording of everything you type.

- **Optional diagnostics.** Diagnostics is off by default. When you enable it in extension Settings, the extension records allowlisted task, operation, control, connection and runtime events. Records include timestamps, sequence numbers, severity, source context, predefined methods/reasons/error codes, and locally generated task/operation numbers. Background and sidepanel console calls contribute severity and argument counts only; runtime errors contribute safe error classes/codes, not messages or stacks. Your configured Relay and Agent can request and export these records, the actual extension version, and capture completeness metadata. Diagnostic records do not include page text, URLs, input values, cookies, connection Keys, request/response bodies, or arbitrary console/error messages. Your Agent cannot turn this setting on remotely.

The extension has no separate registration form requesting your name, email address, age, postal address, or government identification. It does not request device geolocation or include advertising or third-party analytics SDKs. Content you choose to send, or that appears in a task page or screenshot, may itself contain personal or sensitive information.

## How information is used and shared

Information is used to connect to your configured Relay and Agent, answer messages, perform requested browser tasks, display task activity and previews, and restore local preferences and recent conversation history.

Messages, original attachments, selected text, page context, and task observations may be transmitted to your configured Relay and Agent. When your Agent uses external models or tools, those services may receive the information needed for their operation. Browser actions such as submitting a form also send information to the website involved in that action.

The extension does not include a mechanism that sells user data or sends it to advertising services. It does not use user data for advertising, creditworthiness decisions, or lending. Data use and transfers through the extension are limited to its stated user-facing functionality. Zylos Browser's use of information received through Chrome APIs adheres to the Chrome Web Store User Data Policy, including its Limited Use requirements.

## Storage, retention, and deletion

**Site permissions.** Settings manages one configurable access-rule system.
Former billing, financial and security blocks are default-deny rules that you can
disable or change to read-only/interactive; they are not a second immutable gate.
Custom rules match exact HTTP(S) origins, domains, subdomain wildcards or a bounded
hostname-only regex subset. Domain matches span HTTP(S) schemes and ports;
exact origins retain scheme/port isolation. Newest matching custom rules override
older/default rules; matching defaults use the most restrictive mode. No matching
rule retains normal page behavior. Custom rules include mode, creation time
and expiry (1, 7 or 30 days, or permanent), persist locally across worker restarts, and are
bound to your configured Relay/Key recipient. Changing that recipient clears
the custom rules and history and restores default settings. You can revoke custom
rules or edit default modes/enabled state in the panel.
New rules default to one day. Permanent rules have no expiry and remain until
revoked or the connection recipient changes. Existing rules keep their original expiry.
Trailing DNS dots are normalized before matching. Regex wildcard prefixes must
end at a label boundary before their fixed domain suffix. A coordinate hit on a
cross-process iframe checks its whole known subtree; a restricted descendant can
therefore prevent input elsewhere in that iframe. Unresolved targets fail closed.
Default settings store only stable ids, modes and enabled states. Invalid saved
records are handled individually. Damaged restrictions pause automation and show
a panel warning; the explicit reset removes custom rules and restores defaults.
Clock rollback keeps deny/read-only rules active and does not activate future
interactive grants.
Text insertion and keypress check the top frame and the frames on the focus
chain before native dispatch, because native text goes only to the focused
document. A restricted frame that holds focus blocks typing; an unfocused one
(for example a hidden payment iframe) does not. When focus cannot be resolved,
every known frame is checked. Default rules screen both raw and
parsed canonical URLs before navigation. These browser checks and native events
are not atomic: a malicious page can still insert or navigate a frame, or move focus into a frame, after the
last check, particularly during coordinate pointer input. This residual timing
window cannot be ruled out by the permission checks.
Read-only access permits page reads, screenshots and scrolling but denies clicks,
typing and submissions; interactive access permits actions, while password/OTP
field protections remain. Authorized page content can reach your Relay and Agent
through the usual task observations. Only the local panel can change permissions.

Filling password, key and one-time-code (OTP) fields needs two separate
switches (#54, #68). The first is the site rule: the field's own frame must be
on a site where actions are allowed. The second is a credential-entry
permission for one exact origin (scheme, host and port), with its own expiry:
60 minutes, 1 day, 7 days, 30 days or long-term (no expiry until you revoke it).
The native confirmation popup defaults to 60 minutes; selecting a duration does
not grant access without clicking Allow this site. Site rules
of any kind, including domain and pattern rules, cannot grant password entry by
themselves; only an exact-origin credential-entry permission can. Both switches
are off by default and only the local extension UI can turn them on: the
native confirmation popup, the sidebar's request card, the sidebar's
current-site bar, or the settings page.
The Agent, Relay and webpages cannot. The two switches are independent.
Changing the site rule does not delete the credential-entry permission; it
only decides whether the permission takes effect. Revoking a custom site rule
returns the site to the default rule, and most sites allow actions by default,
so filling usually keeps working after the custom rule is gone. Only a
read-only or blocked rule (custom or default) stops it. While the site is
read-only the sidebar marks the permission "site is read-only, not in effect";
on a blocked site the sidebar does not show the credential line at all, and
filling is refused in both cases. To stop the Agent filling passwords on a
site, revoke the credential-entry permission itself.
You can revoke it in the sidebar or the settings page. Rules saved by earlier versions that allow only OTP entry
keep allowing OTP entry while they are active. The extension checks both
switches for the field's own frame on every input step, and the value is
written only after the same last-moment check that ordinary typing passes (task
still valid, no new owner message, extension online). The Agent still cannot
use key presses in password or OTP fields. Field values stay redacted in page
observations. A password, key or code the Agent enters is kept only in worker
memory for up to ten minutes so detailed diagnostics can redact it; it is never
stored. The access history records an `otp-fill` or `password-fill` entry with
the origin only. Password fields are `input[type=password]`; a field a page has
switched to plain text (for example with a "show password" button) is not
recognized as a password field. When the Agent's fill or type on such a field
is refused, the sidebar shows a request card for the exact origin of that
field's frame (which can be an embedded frame of another site); nothing changes
until you click Allow there. Refusals that only come from where keyboard focus
happens to be (for example a key press while another frame holds focus) do not
show a card. Allowing or refusing is reported to the Agent in its
next result.

The extension also shows a compact browser-managed confirmation popup below
its toolbar icon (#79), over the current webpage. It displays the current
page's origin, the target field's origin, and the kind of input (one-time code
or password/key), never the sensitive value. It is an extension page in the
browser's own popup UI, not an element injected into the website: page scripts
and styles cannot edit or reposition its controls. Only messages from that
trusted extension UI are accepted; normal webpage and extension-tab messages
cannot authorize input.

The answers are "Allow once", "Allow this site (60 minutes)" and "Deny".
One-time permission stays only in worker memory, covers that field on that
page in that tab, is consumed by one write, expires after 2 minutes, and is
invalidated on denial, navigation, Stop or task end. It is never stored.
Site permission is the same exact-origin credential-entry permission described
above, with a 60-minute expiry and revocation in the sidebar or settings.
A different target origin receives a warning and only "Allow once anyway" or
"Deny"; it cannot save site permission from the popup.

While a request is pending the task waits up to 2 minutes and Agent input to
that tab is blocked. Closing the popup does not answer it: the toolbar can
reopen the same request. Resizing the browser window is not itself a denial.
The extension keeps checking the task, page, tab control, site access, owner
messages and target field, including frames. It rechecks the target before
accepting a decision. When the request becomes invalid it ends without a new
permission. If the popup cannot open, the sidebar request remains the fallback.
The Agent receives only the origin, kind and decision in the current round's
result. The access history records popup decisions only through the existing
`grant-credential`, `otp-fill` and `password-fill` entries.

Besides `autocomplete="one-time-code"`, inputs whose name, id, label or
placeholder clearly describe a verification code (or a numeric 4-8 character
"code" field) are treated as OTP fields. Promo, postal, invite, card, PIN and
similar words only exclude the generic "code" rule; image captcha fields are
not OTP fields, but SMS/phone captcha fields are. This detection is heuristic.

The extension keeps at most 200 permission/access records for seven days in
local extension storage. They contain the exact origin (scheme, host and port),
action, permission identifier, mode, timestamp and allowed/denied decision. They
do not contain full paths, query strings, page contents or input values. This
history is available in local Settings, not the Agent diagnostics API. An allowed
decision does not establish that the action completed. Revocation stops current
access before persistence; if storing it fails, the panel reports the failure,
and the old saved grant may reappear after worker restart until its expiry.

**Detailed local diagnostics is a separate opt-in.** It captures bounded console strings and Error messages/stacks from the extension background and sidepanel, plus handled browser-operation errors. It does not subscribe to webpage consoles or DevTools logs. Ordinary objects, functions, symbols and bigints are omitted and marked incomplete. Error string data fields are read directly; Chrome's cached native stack getter is allowed only for known native Error prototypes with default formatting and no name/message accessors. Custom getters, custom stack formatters and toJSON methods are not deliberately invoked. Prototype/descriptor inspection can trigger Proxy reflection traps, so this is best-effort diagnostic instrumentation, not a sandbox for hostile JavaScript objects.

While enabled, detailed capture also records CDP method names, call IDs, elapsed time, success/error status, debugger attach/detach and bounded target presence checks. Target identifiers are replaced with capture-local opaque numbers. This metadata excludes command arguments and result values. Native errors still pass through the text rules below and may contain private information.

The local preview packages these records into an incident bundle. It retains at most 256 protocol task/action correlations and eight incidents for operation errors, debugger detachment or control loss. Each incident reports available records in a 30-second-before and two-second-after window, with explicit capture gaps. The bundle includes connection/control state at the trigger and at preview time; a stored tab-group reference does not prove the group still exists. Optional independent, read-only checks of the permitted, pinned top document report visibility, readiness, HTTP/HTTPS category, bounded iframe count, focused element category and input disabled/read-only flags. They never read page text, input values, URLs or screenshots. Checks do not delay or retry browser actions and may finish too late for a true pre-incident observation; timestamps and gaps disclose this. Terminal control loss starts no new page check. Extension and Remote clocks are not assumed aligned. No bundle establishes a root cause or reconstructs missing history.

A read-only observer may run in the isolated world of the currently controlled, permitted top-level document, including a borrowed tab. It records iframe additions/removals/src mutations using document-local opaque numbers, protocol categories, and observation timestamps; it does not export iframe URLs, extension identities, page text or input values. It does not inspect iframe documents or shadow roots. Injection is pinned to the verified document and stops on scope changes, disable or expiry. Limits are two minutes per probe, 256 iframe IDs, 512 events, 64 buffered mutations and bounded scanning. Limit/unavailable/expiry statuses identify capture gaps. Pending records may drain after control ends while the same consent, document and task generation remain valid; no browser action is resumed. The observer does not bypass denied access.

Detailed records remain in background-worker memory for at most ten minutes, 1 MiB and 1,000 records. Overflow evicts oldest records and reports drop counts; serialization limits and reported panel transport losses are recorded. Capture starts partway through an existing runtime and cannot reconstruct previous events. A panel closing, a process crash or failed loss reporting can lose additional events. Disable, expiry, connection-setting changes or worker restart clear the capture; it is not automatically enabled again.

Within the eight-incident limit, detach incidents take priority over ordinary operation errors. Related trigger facts merge only for the same action and capture scope. Missing active actions are not inferred from completed actions. Snapshot timing is compared to action start, with equal-millisecond ordering explicitly unresolved. Successful preview-frame acknowledgements are summarized at most every five seconds; individual failures and slow calls remain available. Iframe records retain observation and receipt timestamps separately. Target-type metadata identifies an earlier or current bounded debugger query, not a proven cause of detachment.

Detailed text may contain private data from extension operations. The capture removes the configured connection Key and recognizable credential patterns, and removes credentials/query/fragment parts of HTTP URLs. These rules cannot identify all secrets or personal information. Review the local JSON preview before explicitly downloading or sharing it. Download uses the exact preview bytes and displays their SHA-256; files include capture/runtime identifiers, timestamps, extension version, a unique build identifier and available source-commit/dirty metadata. The metadata-only `diagnostics.get` interface never returns these detailed records. The separate one-time sharing interface described below requires additional local authorization. Disabling capture cannot retract a file already downloaded or copies you explicitly shared.

Permission for the connected Agent to start tasks is off by default. A started task either opens a new task tab or works on the tab you are viewing when the request arrives; for the latter, the tab's URL and title are sent to the Agent as for a side panel message, and site access rules and restricted pages still apply. When you turn it on you choose one day, seven days (default), 30 days or until turned off. The grant is saved in local extension storage as the Relay URL, the non-secret Key identifier and its grant/expiry times, and is restored after a worker or browser restart until it expires. Turning it off, its expiry, or changing the Relay URL, Key or connection switch removes it and stops an Agent-started task in progress.

Connection settings, the installation identifier, language preferences, recent chat history, bounded Agent progress history, attachment metadata, small image previews, and task-recovery information are stored in the extension's local storage in your Chrome profile. The extension uses local storage, not Chrome's sync storage, for these records.

With a compatible Remote, the live background worker temporarily retains unacknowledged task requests, additional owner messages, and completion receipts in memory so a brief transport interruption does not lose them. These frames can include the original message, attachments, page context, and operation results already needed for the task. The queue is limited to 64 frames, and disconnected-task recovery expires after at most two minutes. Acknowledgement removes the queued frame; task cancellation drops pending request/input frames, and configuration changes clear the queue. Recovery does not add persisted copies of these payloads and does not survive a worker, browser, or Remote process restart. Existing local chat history and a bounded recovery-failure notice remain subject to the retention controls above.

The diagnostic preference is stored locally. Diagnostic records are kept separately in Chrome extension session storage, limited to 1,000 events and 256 KiB, and records older than 30 minutes are excluded when the buffer is read or updated. Capture identifiers, local counters, partial-capture and restart/loss metadata accompany that buffer. Enabling diagnostics during a task starts a new partial capture and does not recover earlier events. Browser-session storage is not a permanent log archive. Turning diagnostics off clears the local buffer; changing the Relay URL or connection Key also disables diagnostics and clears it before saving the new recipient. The diagnostic retrieval endpoint does not create a separate persistent log archive on Remote. Your Agent or other tools may retain or export a fetched copy; turning the switch off cannot retract copies already returned to those services.

Original attachment files are not retained in local chat history. Zylos Browser Remote 0.10.0 writes task-owned temporary attachments and screenshots on the Agent host and attempts to delete those files when their task ends. A process crash or filesystem failure can prevent that cleanup. This cleanup does not delete your original local files or independent copies, conversation records, logs, or backups made by the Agent, Relay deployment, model providers, or other tools.

Use **Clear chat** to remove the extension's local conversation history and associated stored previews. You can disable the connection in Settings and remove the extension through Chrome to remove its extension-local stored data. Deleting local history does not delete records already held by your configured services; contact those service operators for their retention and deletion controls.

## Connection security and your choices

Use a trusted Relay and Agent. Remote connections should use `wss://`; local development can connect to a service on the same machine using `ws://127.0.0.1`. The current extension also accepts user-entered `ws://` endpoints, which are not encrypted in transit, so do not use an unencrypted remote endpoint for sensitive data.

The connection Key is stored in Chrome extension local storage for reconnection; the extension does not add its own encryption layer to that stored value. Protect access to your Chrome profile and revoke or rotate a Key through your Relay operator when it is no longer needed.

Before sending a message, consider the current page context and any selected text or attachments. You can remove a quoted selection or attached file before sending, stop an active task, or disable the Relay connection. Stopping a task does not retract data already transmitted.

## Changes and contact

Changes to this policy will be published with the project. For questions about the extension or this policy, contact the project maintainers through the [project support page](https://github.com/zylos-ai/zylos-browser-extension/issues). That page is public: do not post connection Keys, private conversations, files, or other sensitive information there. For private records held by a configured Relay, Agent, or AI provider, contact that service's operator directly.

## Optional one-time detailed diagnostic sharing

Detailed capture remains local by default. In the extension settings, a user can prepare and inspect a fixed JSON snapshot, its SHA-256 digest, and the currently configured Remote recipient. A separate unchecked consent control and authorization button permit one retrieval of that exact snapshot. Future log events are excluded. This transfer is available only over WSS.

The Remote service, its operator, the Agent and the Agent's configured AI provider may receive and retain the diagnostic text. Text can contain sensitive information despite pattern redaction. Their retention policies apply to received copies; the extension cannot delete them. No sharing authorization is inferred from enabling local capture.

Authorization expires within two minutes, or when capture expires, whichever comes first. Capture disable, configuration changes, disconnect, or explicit revocation invalidate it. Authorization is consumed before sending a response. A lost response may therefore prevent retrieval; retries do not automatically authorize another transfer. Raw snapshots are not included in general browser state, chat, or metadata diagnostics.
