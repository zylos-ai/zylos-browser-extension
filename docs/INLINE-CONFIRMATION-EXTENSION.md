# Inline confirmation extension proposal

This proposal extends the fixed-corner confirmation card from credential entry to actions that can expose data, change an account, or cause an external side effect.

## Scope and priority

Implement in this order.

1. **Irreversible page actions**
   Payment, transfer, order submission, publishing, deletion, sending email or messages, and changing a subscription.
2. **File operations**
   Upload, download, export, import, and browser-triggered save operations.
3. **Account and permission changes**
   OAuth consent, API key creation or revocation, changing recovery details, and enabling or disabling security controls.
4. **Cross-site and embedded-frame transitions**
   Any action whose actual target origin differs from the task origin, including external iframes.
5. **Private data reads**
   Clipboard, contacts, messages, identity documents, and financial records.

## Card contract

The card remains fixed in the lower-right corner of the actual page. It must show a value-free summary before the action runs.

| Field | Requirement |
| --- | --- |
| Source | Origin and page that caused the request |
| Target | Actual origin, frame, and page or control |
| Action | Human-readable operation such as “submit order” or “upload file” |
| Summary | Amount, recipient, filename, permission scope, or read range when available |
| Choices | “Only this time”, “Allow this site” when safe for that action, and “Deny” |
| Details | Full target and validation state, with secrets and private contents redacted |

`Allow this site` is permitted only for repeatable, reversible operations. It must not be offered for payment, transfer, deletion, publication, account security changes, file upload, or private-data reads. Those actions are one-time only.

## Binding and invalidation

A one-time decision binds to the task ID, tab ID, frame ID, page URL without the fragment, action method, element identity, and a digest of the value-free summary. It is consumed immediately before dispatching the browser event. It cannot authorize another control or a later round.

Invalidate the pending card and any grant when the page navigates, the target element disappears or changes, the frame origin changes, the summary changes, the tab closes, the task stops, the card is hidden or tampered with, or the timeout expires. The action stays blocked when the card cannot be rendered or validated.

For source and target origin mismatch, show the red warning state and default to denial. The secondary one-time allow must repeat the target origin and action in its label.

## Action-specific rules

- **Submit, send, publish, delete, pay, transfer**
  Show the control label and recipient or amount. Never allow a site-wide grant.
- **Upload**
  Show filename, byte size, source application, destination origin, and destination field. Never show file contents. Never allow a site-wide grant.
- **Download or export**
  Show filename, source origin, and whether the operation is a page navigation or a generated file. The grant covers one download event only.
- **OAuth and account changes**
  Show the account, site, and exact permission scope. Never grant a broad site rule.
- **Private reads**
  Show the source, data class, and bounded range. The card authorizes one read and does not reveal the data in the audit record.

## Audit and failure behavior

Audit records contain the action class, origin pair, target binding, decision, and reason for invalidation. They never contain passwords, codes, file contents, clipboard text, message bodies, or full query strings.

If the card is unavailable, stale, mismatched, or rejected, return a fail-closed result and perform zero input, zero submission, zero upload, zero download, and zero irreversible action. A sidebar fallback may explain the block, but it must not silently grant the action.

## Acceptance matrix

- A valid one-time approval performs exactly one bound action.
- Replaying the same approval against another element, page, frame, tab, or summary is rejected.
- Every page or target change before dispatch invalidates the approval.
- Origin mismatch is visibly red and denied by default.
- No site-wide option appears for irreversible, file, account-security, or private-read actions.
- Card failure, timeout, tampering, or user denial produces no side effect.
- Audit output contains no secret or private content.
