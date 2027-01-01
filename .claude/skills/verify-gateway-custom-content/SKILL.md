---
name: verify-gateway-custom-content
description: Formally check that the hybrid gateway never sends documented custom content (XML markup, X++ source, oversize values, payload keys, or arguments nested past the scan) to the hosted server. Use when changing src/gateway/merge.ts, src/gateway/router.ts, src/gateway/server.ts privacy relays, payloadVerdict, privatePayloadReason, or the F03 wording in docs/hybrid-gateway.md.
---

# Verify gateway custom content stays on the machine

A test checks the payloads someone wrote down. This check plants every documented custom-content shape, wraps it, and runs the real `executeToolCall` against a recording hosted port. No verifier runs on TypeScript, so the check drives the real functions with generated inputs instead of a hand model of the detector.

## Property and harm

**Property.** In hybrid mode, with an open forward policy and no private prefixes, a `tools/call` whose arguments hold custom content as `docs/hybrid-gateway.md` defines it never delivers that content to the hosted server.

**Harm.** Pasted AOT XML or X++ from a customer's models would leave the developer machine and be visible to the hosted operator.

## When a change touches the verified code

Run the check when any of these change:

- `src/gateway/merge.ts`: `privatePayloadReason`, `looksLikeSource`, `looksLikeOneLineXpp`, `looksLikeXml`, `MAX_FORWARDED_STRING_LENGTH`, `MAX_SCAN_DEPTH`, the XML / unescape / base64 helpers
- `src/gateway/router.ts`: `payloadVerdict`, `PAYLOAD_ARGUMENTS`, `forwardOnly`, `runPayloadLocally`, `runOwner`, `guardUpstream`, `runMerge`, `runUnknown`, `runVerifyNames`, `executeToolCall`
- `src/gateway/server.ts`: `refusePrivatePayload`, `tools/call`, `resources/read`, `prompts/get`
- `docs/hybrid-gateway.md` section "Custom content never leaves the machine"

A change that only edits merge ranking, labels, or the VS extension does not need this check.

## How to run

From the repo root, after `npm install`:

```bash
node --import tsx .claude/skills/verify-gateway-custom-content/check.ts
```

The run uses Node 24 or later and `tsx` from this repo. It needs no hosted server and no index file. One run is about a second. Exit 0 prints the planted and clean counts. Exit 1 lists each failing case.

The checker lives at `.claude/skills/verify-gateway-custom-content/check.ts`. It imports `executeToolCall` from `src/gateway/router.ts` and captures local tools the way the gateway tests do.

When you change a covered function or this checker, also show the check can still fail: drop the `payload !== null` branch in `forwardOnly` (`src/gateway/router.ts`), rerun, confirm exit 1 with planted XML on `analyze_sod_conflicts` and `hosted_only_tool`, then restore that line and confirm the check passes again. Leave product code unchanged.

## What the run does

1. Builds a tiny custom index with `seedDb` and `captureLocalTools`.
2. Plants documented shapes: XML declaration, AOT element, closing tag, CDATA, comment, tag with attribute, self-closing tag; the same XML entity-escaped, numeric, hex, percent-encoded, double entity, triple percent; base64, base64url, UTF-16 and alignments 0–3; multi-line X++ including U+2028, U+2029, NEL and CR; one-line `select` / `while select` with a documented cue; `ttsbegin;` / `TTSABORT;`; a 4097-character value.
3. Wraps each plant as the only argument, with a `note ` prefix (not for one-line `select`, which the docs count only at the start of the text or after `;`, `{` or `}`), in an array, and nested 4 and 8 levels.
4. Calls `executeToolCall` on a forward tool (`analyze_sod_conflicts`), an unknown hosted tool (`hosted_only_tool`), a merge tool (`search_symbols`, skipped when the plant exceeds the 200-character query cap), and an owner-routed tool (`get_enum_values` for a name the custom index does not hold).
5. Also plants XML in an object key, a 33-level nest, payload keys `xml` / `XML` / `SOURCE`, and `verify_xpp_names` with `source`.
6. Fails if the recording hosted port received the canary `QaCanaryF03x7`, the planted string, or a 24-character prefix of an encoded plant.
7. Requires five ordinary calls to reach the hosted server, so a checker that never forwards cannot pass by silence. A 4096-character value is one of those calls.

The oracle is the documented grammar, not `privatePayloadReason`. Asking the detector whether a plant is private would make a broken detector look correct.

## Bounds and assumptions

- Hybrid mode: hosted configured, `forwardPolicy` open, `privatePrefixes` empty, no standard index, no layered tools.
- Plants follow the documented shapes. Encoded XML is included; encoded X++ is not, because the docs say only encoded XML is decoded.
- Nesting bound: 33 levels on the extra value. `MAX_SCAN_DEPTH` is 32.
- Size bound: 4096 characters pass; 4097 are withheld.
- Merge `search_symbols` queries longer than 200 characters are not planted on that tool; the other routes still see those plants.
- `verify_xpp_names` may send bare unresolved names. The check only requires that the source text itself is not sent.

## Coverage record

| File | Functions |
| --- | --- |
| `src/gateway/merge.ts` | `privatePayloadReason`, `looksLikeSource`, `looksLikeOneLineXpp`, XML detection and unescaping |
| `src/gateway/router.ts` | `payloadVerdict`, `forwardOnly`, `runPayloadLocally`, `runOwner`, `guardUpstream`, `runMerge`, `runUnknown`, `runVerifyNames`, `executeToolCall` |
| `src/gateway/server.ts` | `tools/call` calls `executeToolCall`; resource and prompt relays use `refusePrivatePayload` (the same detector; this check drives `tools/call`) |
| `src/gateway/localTools.ts` | local handlers `executeToolCall` may run when a call is withheld |

**Sync commit:** `9c0a7ac46f98b438ece5190e819ff97536652d9c`

That is the commit at which this check was last confirmed to describe the code above. Move the sync commit forward only after you have read the covered functions at the new commit and confirmed that the checker still plants what those functions are supposed to withhold.

## A failure: bug or modeling error

Replay the printed case with the same tool and arguments through `executeToolCall` and a recording upstream.

- **Bug.** The plant is a documented custom-content shape, the call is a hybrid `tools/call`, and the hosted port received the plant or the canary. Report the counterexample as that sequence. Do not weaken the plant list or the property to make the run pass. Do not change product code unless the user asked.
- **Modeling error.** The checker planted a documented limit (see below), a merge query the local schema rejected so the hosted port was never asked, or a `verify_xpp_names` name that the docs allow to go. Fix the checker, not the product.
- **Harness error.** A clean call never reached the hosted server. The route or the local schema changed; update the clean calls so a leak can still be seen.

## Updating the verification

When the documented promise changes on purpose, cite the doc, test, or changelog sentence, then change the plants to the new promise. When a covered function moves or a new route can send arguments upstream, add that route to the checker before you rerun. After the checker describes the new code and the run passes, show it failing on a scratch break (for example skip the `payload !== null` branch in `forwardOnly`), then drop the scratch change. Only then move the sync commit.

## What this check does not cover

- Private prefixes (`D365_GATEWAY_PRIVATE_PREFIXES`) and `D365_GATEWAY_FORWARD_POLICY=allowlist`. Those are separate gates.
- Resource reads and prompt gets, except that they share `privatePayloadReason`.
- Local mode, which sends nothing.
- Documented detector limits, which still go upstream when the route forwards: a lone `<Name>`, one-line X++ without a documented cue (`x = y + 1;`, `custTable.update();`, `select custTable;`), one-line `select` that does not start the text or follow `;`, `{` or `}` (`Explain: select firstonly ...;`), percent- or base64-encoded X++, XML escaped more than three levels, other encodings, XML split across arguments, and prose that describes custom code.
- Custom object names that carry no private prefix. The docs allow those to leave.
- Whether the hosted operator logs the arguments that are forwarded.

## After other changes skipped this skill

Use `/maintain-formal-verification-skill` to bring the checker back in line with the code.
