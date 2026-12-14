# Demo prompt

A ready-to-paste prompt that exercises the UI side end to end — a component set, a full set of mobile screens built from it, prototype links between them, and the audits that check the result. Use it to try the MCP end to end, or as a smoke test after an install or upgrade.

## Before you paste

1. Figma is open with the Figma Plugin MCP plugin running, and `figma_status` reports connected (see [`SETUP.md`](./SETUP.md)).
2. Start from an empty page — the demo draws a lot.

The prompt tells the agent to invent any missing context (as long as it stays logical) and not to stop and ask for confirmation, which is what you want from an unattended demo.

## The prompt

```text
Using the Figma Plugin MCP, produce a demo of an authentication flow for a mobile app: a component set and every screen of the flow.

## Scope

Cover:
- Log in (including failed attempts and error states)
- Sign up
- Forgot password
- A personal profile screen reached after a successful login, with a Log out action
- Set / change password

## Deliverables

1. Set up design tokens (colours, radii, spacing) first, in a friendly, playful, "cute" mobile visual style.
2. Build the component set before any screen (buttons, inputs, cards, headers, etc.), as real components with variants and properties, bound to the tokens.
3. Draw a mobile screen for every step and case — error, loading and empty states included; none may be missing. Build every screen from instances of the components, not copies.
4. Wire prototype reactions so the screens can be clicked through: each button navigates to the screen it leads to.
5. Verify before you show me anything: run layout_audit and a11y_audit on every screen and fix what they report, then take one screenshot of the whole page.

## Assumptions

This is a demo. Where the brief is silent, invent any additional context, copy or sub-cases you need, as long as they are logical and consistent across the screens. Do not stop to ask for confirmation — make reasonable decisions and proceed.
```

## What you should get

| Part | Look for |
|---|---|
| Tokens | Colour, radius and spacing variables, created once and bound — no stray hex values on the screens (`audit_design_system` reports high compliance) |
| Component row | Buttons, inputs, cards and headers drawn once as component sets with variants, before any screen |
| Mobile screens | One per step and case: log in, failed log in, sign up, forgot password, reset sent, set password, profile, logged out — error and empty states included |
| Prototype | Clicking through in Present mode follows the flow, including the error paths back to the form |
| Audits | `layout_audit` clean (no overflow, clipping or truncated text), `a11y_audit` with no contrast or tap-target findings left |

The audit results are part of the demo — ask the agent to show what it found and what it fixed.
