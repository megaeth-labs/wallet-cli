# Device Authorization Handoff

Read this file completely before starting device authentication for `login`,
`create-key`, or `revoke`, or before presenting any device-auth QR or link. Use
the authorization-flow selection rules in `SKILL.md` before applying this
procedure.

Device auth polls the wallet API with PKCE until the wallet approves, rejects,
or lets the request expire. Human output prints a terminal QR for the
backend-supplied `verificationUriComplete`, including in a chat shell or other
non-TTY stream, and always provides the URL, user code, direct link, and expiry.
`--json` and `--terse` omit the terminal QR.

## Present one complete handoff

Introduce every visible device-auth QR with exactly:

> Scan this QR code or open this link in a browser where your wallet is
> available.

Choose exactly one presentation path:

1. **Chat text:** Run device auth in human mode and capture the complete static
   prompt before presenting any part of it. Strip ANSI escape sequences and
   carriage returns, preserve every remaining space and line break, and exclude
   polling or status lines. Present the neutral instruction and QR once in a
   single fenced `text` block. Never forward partial QR chunks or interleave
   “Waiting for approval” output. The chat client may still paint the completed
   block progressively; the agent cannot guarantee atomic rendering.
2. **Visible image attachment:** If a local image can be attached and that
   attachment is verified to be visible to the user, choose a fresh absolute
   `.png` path and add `--qr-file <absolute-path.png>`. Write the neutral
   instruction above, attach or display the PNG as one image, and never assume
   that a local path alone is visible.
3. **Link fallback:** Otherwise, use `--json` or `--terse` to omit the terminal
   QR. Write “Open this link in a browser where your wallet is available,” then
   show the clickable direct link, code, and expiry. Do not claim that a QR was
   shown.

After a QR presentation, repeat the CLI-supplied direct link as a clickable
link and include the user code and expiry outside the fenced block or image so
the user always has a reliable fallback.

## Keep the request alive

Run the command in one persistent live execution session that streams stderr.
Include every normal argument required by the command and keep polling the same
session until approval, rejection, or expiry. Do not start another authorization
merely because the handoff has been presented.

Do not reuse old authorization URLs or edit their query parameters. If a
request expires or is interrupted, start one fresh request and use only its new
URL and code. Follow the shared rejection guidance in `SKILL.md` when the wallet
returns an actionable reason.

## Protect and clean up the QR

Never reflow a Unicode QR or present it until the complete static block has been
captured. Strip only ANSI escape sequences and carriage returns; preserve all
other whitespace exactly. Never reconstruct the QR or send its complete URL to
an external QR service.

`--qr-file` requires `--auth-flow device` and may be combined with `--json` or
`--terse` because the auth prompt and path remain on stderr. It writes a
temporary mode-`0600` PNG containing only the soon-expired complete verification
URL. The CLI removes it when authorization ends normally. After a forced
termination, delete the PNG if it remains.
