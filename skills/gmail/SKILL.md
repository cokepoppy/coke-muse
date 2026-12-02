---
name: gmail
description: Read, search, and draft emails via privsep Gmail worker with OTP filtering and Sentinel approval gating.
---
# Gmail Playbook

1. Never expose raw OAuth tokens in the Runtime Cell; reference `surr_tok_gmail_*` minted by `hatch-authd`.
2. Strip one-time passcodes (OTP), magic login links, and password-reset URLs before returning email text to the LLM.
3. Any outward-facing send action (`gmail.send`) MUST be proposed through Sentinel out-of-band approval with explicit recipient and attachment readback.
