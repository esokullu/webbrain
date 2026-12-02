# WebBrain V50 — Decision-First Architecture & Parallel Execution Engine

> **Status:** Design & Phased Implementation Specification (`feat/v50`)
> **Primary Decision Model:** TypeSafe System One **Jev 1.14** (`jev-1.14.0` / `jev-latest`) — **provider-agnostic** across OpenRouter, WebBrain Compass, local LAN servers, and on-device WebGPU (`Compass VLD`, `D1`)
> **Targets:** Chrome MV3 (`src/chrome/`) & Firefox MV2 (`src/firefox/`) with byte-identical shared logic

---

## 1. Executive Summary & Trace-Driven Motivation

WebBrain V50 restructures the agent execution loop from an **LLM-every-step** architecture into a **two-stage Decision-First** pipeline paired with a **parallel tool execution engine**.

Analysis of **6,725 production OpenRouter trace checkpoints** (August–October 2026) and daily `webbrain-improver` session audits through **November 25, 2026** (extension cohorts up to `49.2.0`) established five primary latency bottlenecks:

| Empirical Finding (Production Traces & Audits) | Measured Value | V50 Architectural Remedy |
| --- | --- | --- |
| Active LLM generation latency dominates step time | **p50 3,653 ms**, mean **7,294 ms**, p90 **20,519 ms** | Route routine steps through a sub-second decision model (**~430–500 ms** observed on Jev 1.14) before invoking an LLM |
| Mechanical browser actions & reads dominate tool volume | **~85%** of 3,559 tool calls (`get_accessibility_tree` **29.6%**, `click_ax` **12.9%**, `click` **9.2%**, `read_page` **5.9%**, `scroll` **5.1%**, `set_field`/`type_*` **7.8%**, `navigate` **4.7%**, `wait_for_stable` **4.2%**, `inspect_viewport` **2.8%**, `press_keys` **1.4%**) | Expand Stage-1 decision coverage across AX-Tree AND Vision modes, including auto-pagination (`192` AX + `37` `read_page` continuations) |
| Vision Mode ("Tesla mode") bypassed fast decisions | **67.3%** of trace checkpoints carry screenshots, yet `_maybeJevFastTurn` immediately returned `null` in Vision Mode | Enable multimodal `assets` + Jev 1.14 `box` bounding-box grounding directly inside Vision Mode with confidence-gated `zoom` |
| Single-call turns & sequential multi-URL research | **97.5%** of tool turns emit 1 call; `fetch_url`/`research_url` (**2.7%**) execute serially in `_executeToolBatchInner` | Partition contiguous read-only calls into a bounded parallel pool (`fetch_url`: 6, `research_url`: 4) + add `llm_research_plan` batch fan-out |
| High daily volume of internal helper LLM calls | **429–602** internal helper calls/day (`planner`, `run_mode`, `semantic_*`, `completion_verifier`, `ask_handoff`) | Consolidate turn-start checks (`run_mode`, `plan_need`, `research_intent`) into one parallel decision request and run semantic batches concurrently |

### Core Design Principles

1. **Decision-First, Provider-Agnostic (Jev 1.14 First):** Every step first queries the configured decision model using a capability-negotiated request. TypeSafe `jev-1.14.0` unlocks full multimodal `assets` + `box` + `Long-Context` capabilities, while OpenRouter (`cloudflare/clef-flash` or any `output_modalities=decisions` model), WebBrain Compass, local LAN endpoints, and on-device WebGPU (`Compass VLD`, `D1`) degrade gracefully via declared capability flags.
2. **Typed Stage-2 Escalation Results (Never an Opaque "Give Up"):** When the decision model cannot complete a step deterministically (or returns a typed escalation route), it emits a specific `stage2` escalation code (`llm_compose_values`, `llm_research_plan`, `llm_synthesize_answer`, `llm_dev_or_code`, `llm_complex_ui`, `llm_clarify_or_guard`, `llm_low_confidence`, `llm_coordinate_target`) so WebBrain invokes the smallest, fastest Stage-2 LLM query needed—and returns control to the decision model on the next page state change.
3. **Parallel Execution Wherever Safe:** Independent read-only tools (`fetch_url` `GET`/`HEAD`, `research_url`, memory/scratchpad/uploaded/local file reads) execute concurrently within bounded worker pools while preserving exact `tool_call_id` message ordering, deduplicated host permissions, and mutating/stateful barriers.
4. **Zero Guard Weakening:** Every decision-generated tool call passes through WebBrain's existing `_executeToolBatch` lifecycle: capability × origin permission gates, all five hard guards (`recipient`, `deletion`, `money`, `credentials`, `unrequested_publication`), `_wrapUntrusted` prompt-injection fences, screenshot redaction, and loop detection.

---

## 2. System Architecture Diagrams

### 2.1 Two-Stage Decision-First Execution Loop

```mermaid
flowchart TD
    A["Turn or Step Start<br/>(Task + Approved Plan + Recent 5 Actions + AX Snapshot / Vision Frame)"] --> B["Stage 1: Decision Model Single Parallel Request<br/>(operation + target/box + params + safety/progress)"]

    B -->|"High Confidence + Deterministic Tool"| C["Direct Tool Dispatch (0 LLM Turns)<br/>Permission Gate + 5 Hard Guards + Loop Detector"]
    C -->|"Updated AX Snapshot / Vision Diff"| A

    B -->|"Low Confidence or Typed Stage-2 Route"| D{"Typed Stage-2 Escalation Result"}

    D -->|"llm_compose_values"| E["Lightweight JSON-Only LLM (No Tool Schemas)<br/>Generate form values / message draft"]
    E -->|"Cached values mapped by Stage 1"| C

    D -->|"llm_research_plan"| F["Focused Research Plan LLM<br/>Emit 2..5 independent URLs"]
    F -->|"Concurrent Fetch/Research Pool + Decision Triage"| A

    D -->|"llm_synthesize_answer"| G["Answer / Completion LLM<br/>Streaming Ask reply or verified done summary"]

    D -->|"llm_dev_or_code / llm_complex_ui /<br/>llm_clarify_or_guard / llm_low_confidence /<br/>llm_coordinate_target"| H["Full Stage-2 LLM Turn (Single Step)<br/>Context cooldown until page/screen changes"]
    H -->|"Tool result / new page state"| A
```

### 2.2 Provider-Agnostic Capability Negotiation (Jev 1.14 First)

```mermaid
flowchart LR
    CFG["Decision Settings + Active Provider<br/>(decision-config.js)"] --> CAP["resolveDecisionCapabilities()<br/>choice | noul | score | box | images | longContext | imageProtocol | maxTextBytes"]

    CAP -->|"typesafe jev-1.14.0 / jev-latest"| J14["Jev 1.14 Full Path<br/>choice+noul+score+box | typesafe_assets PNG/JPEG | 128 KB Long-Context"]
    CAP -->|"typesafe jev-1.13.0"| J13["Jev 1.13 Path<br/>choice+noul+score | typesafe_assets (no box -> llm_coordinate_target)"]
    CAP -->|"openrouter / compass / local"| EXT["External SystemOne Path<br/>image_url if vision supported | 1500 B cap for clef-flash | optional box"]
    CAP -->|"webgpu_chat (Compass VLD) / webgpu_d1"| LOC["On-Device WebGPU Path<br/>webgpu_images | choice+noul+score (no box)"]

    J14 --> AX["AX-Tree & Vision Direct Routing"]
    J13 --> AX
    EXT --> AX
    LOC --> AX
```

### 2.3 Parallel Tool Execution & Decision Research Triage Pipeline

```mermaid
flowchart LR
    TC["Turn Tool Calls<br/>(from LLM or Stage-1 Decision Router)"] --> PART["partitionToolCallsForExecution()<br/>Contiguous PARALLEL_SAFE_TOOLS vs Serial Barriers"]

    PART -->|"Serial Barrier (click, type, navigate, browser_batch)"| SER["Sequential Execution<br/>(Exact existing lifecycle & guards)"]
    PART -->|"Contiguous Parallel Span (>= 2 calls)"| PRE["Preflight Validation & Deduplicated<br/>Permission Gate by (capability, host)"]

    PRE --> POOL["Bounded Concurrent Pool<br/>fetch_url max 6 | research_url max 4 hidden tabs | shared AbortSignal"]
    POOL --> ORD["Reassemble Results in Original<br/>tool_call_id Order + Loop Accounting"]

    ORD -->|">= 2 URLs & decisions enabled"| TRI["Single Parallel Decision Request<br/>score (relevance 0..2) + noul (paywall/blocked)"]
    TRI --> MSG["Append Ordered Tool Messages +<br/>Non-Destructive [V50 Research Triage] Annotation"]
    ORD -->|"< 2 URLs or decisions off"| MSG
```

---

## 3. Provider-Agnostic Decision Contract & Verified Jev 1.14 Wire Format

### 3.1 Verified Live TypeSafe Jev 1.14 Wire Contract

Live smoke verification against `POST https://api.typesafe.ai/v1/systemone` (read-only probe with `jev-1.14.0` and `jev-latest`) confirmed the following wire details:

- **Endpoint:** `POST https://api.typesafe.ai/v1/systemone`
- **Default Model ID:** `jev-1.14.0` (calling `jev-latest` also resolves to `"model": "jev-1.14.0"` in the JSON response; `systemone-judge.js` accepts any `jev-*` version when `jev-latest` or `jev-preview` is configured).
- **Observed End-to-End Latency:** **432–500 ms** for a combined multimodal `choice` + `noul` + `box` request on a 1280×720 PNG screenshot.
- **Image Asset Transport (`assets`):**
  - Requires request header `TypeSafe-Danger-Zone-Images: true`.
  - Top-level `assets` map: `{ "<ref>": { "type": "image", "format": "png" | "jpeg", "data_base64": "<raw-base64>" } }`.
  - **Dimension Constraint (Critical):** Each side of an image sent to TypeSafe `assets` MUST be between **280 px and 1568 px** (smaller images return HTTP 400 `"Invalid image dimensions."`), and only **static PNG or JPEG** formats are accepted (no WebP).
- **Long Context Mode:**
  - Opt-in request header `TypeSafe-Danger-Zone-Long-Context: true` raises context limits up to 262k tokens (client enforces a bounded `128_000` byte cap for predictable latency).
- **`box` Primitive:**
  - Request question: `{ "type": "box", "instructions": "..." }`.
  - Response answer: `{ "type": "box", "box": { "top": 0.59, "bottom": 0.68, "left": 0.25, "right": 0.77 }, "confidence": 0.84 }`, where all four coordinates are normalized floats in `[0, 1]` (`top < bottom`, `left < right`) and `confidence` is in `[0, 1]` (or `null`).
- **Usage Accounting:** `usage.input_tokens` and `usage.output_tokens` are non-negative integers (`output_tokens` may be `> 0` on `box` responses, e.g., `66`, while billed at `$0.042 / 1M` input tokens and `$0` output tokens).

### 3.2 Normalized Provider Capability Matrix

Every resolved decision configuration from `resolveDecisionConfig()` includes a normalized `capabilities` descriptor:

```js
{
  choice: true,
  noul: true,
  score: true,
  box: boolean,
  images: boolean,
  longContext: boolean,
  imageProtocol: 'typesafe_assets' | 'image_url' | 'webgpu_images' | 'none',
  maxTextBytes: number,
}
```

| Provider (`decisionProvider`) | Default Model | `box` | `images` (`imageProtocol`) | `longContext` (`maxTextBytes`) | Notes |
| --- | --- | --- | --- | --- | --- |
| `typesafe` | `jev-1.14.0` | **Yes** (`jev-1.14+`, `jev-latest`, `jev-preview`) | **Yes** (`typesafe_assets`, PNG/JPEG 280..1568 px) | **Yes** (`128,000` B; header sent when `>16 KB`) | Primary V50 reference model |
| `typesafe` (explicit older) | `jev-1.13.0` | No (`llm_coordinate_target` in Vision) | **Yes** (`typesafe_assets`) | **Yes** (`128,000` B) | Preserves full backwards compatibility |
| `openrouter` | `cloudflare/clef-flash` (or user choice) | Opt-in (`decisionBoxSupported`) | Configured (`image_url`) | No (`1,500` B for `clef-flash`, `16,000` B otherwise) | Strict byte-budget enforcement |
| `compass` | Managed (`jev-1.14.0`) | **Yes** (`box` enabled) | **Yes** (`typesafe_assets`, PNG/JPEG 280..1568 px) | **Yes** (`128,000` B; header forwarded when `>16 KB`) | Managed `api.webbrain.one/v1/decisions` proxy (`webbrain-cloud`) |
| `local` | `kev-latest` (or user LAN model) | Opt-in (`decisionBoxSupported`) | Configured (`image_url`) | No (`16,000` B) | Uses Chrome offscreen proxy on LAN hosts |
| `webgpu_chat` (Chrome only) | `Compass VLD v6 2B` | No | Yes (`webgpu_images`) | No (`16,000` B) | On-device; `requiresIndependentSuccessConfirmation` |
| `webgpu_d1` | `D1 FP16` | No | Yes (`webgpu_images`) | No (`16,000` B) | On-device; `requiresIndependentSuccessConfirmation` |

### 3.3 Provider Runtime Routing & Feature Availability Matrix

Across deployment topologies (`decision-config.js`, `decision-availability.js`), WebBrain resolves decision routing without requiring repeated key entry once configured (`typesafeApiKey`, `decisionProvider`, and `decisionMode` persist in extension storage). Provider precedence in `selectedDecisionConfig()` is:
1. Explicit `webgpu_d1` (`decisionMode: 'on'`, consented) or explicit `webgpu_chat` (`decisionMode: 'on'`, Chrome)
2. Active **WebBrain Compass** (`provider: 'compass'`)
3. Stored BYOK provider (`typesafe`, `openrouter`, or `local`)

In default `decisionMode: 'auto'`, if an in-browser decision model with a trained probe (`webbrain-one/webbrain-compass-vld-v6-2b-onnx`, `webbrain-one/webbrain-compass-vld-tiny-v5-onnx`, or consented `webgpu_d1`) is downloaded and free on the WebGPU worker, it handles local checks (`done`, `watch`, `completion`) as `local_assist`; on WebBrain Compass, `semantic`, `classifications`, and V50 `browser` AX/Vision routing stay on Compass's managed endpoint.

| Deployment Mode | Endpoint / Model | Enabled Features | Text Budget (`maxTextBytes`) | Phase 2 Parallel Tools & Triage | Phase 3 AX Router (`64` controls) | Phase 4 Vision Router (`box` + Image) |
| --- | --- | --- | --- | --- | --- | --- |
| **WebBrain Compass (`decisionMode: 'auto'`, default)** | `api.webbrain.one/v1/decisions` (`jev-1.14.0` managed proxy) | `done`, `semantic`, `classifications`, `browser` *(+ `watch`/`completion` via downloaded Compass VLD or D1)* | **128,000 B** | **Always on** (parallel span execution + choice triage) | **Enabled** (`64` controls, `1,500`-char excerpt, `20` links) | **Enabled** (`typesafe_assets` + native `box` click/auto-zoom) |
| **WebBrain Compass (`decisionMode: 'on'`)** | `api.webbrain.one/v1/decisions` (`jev-1.14.0` managed proxy) | All switches (`done`, `watch`, `completion`, `classifications`, `browser`, `semantic`) | **128,000 B** | **Always on** | **Enabled** | **Enabled** (`typesafe_assets` + `box`) |
| **TypeSafe Jev 1.14 BYOK (`provider: 'typesafe'`)** | `api.typesafe.ai/v1/systemone` (`jev-1.14.0` / `jev-latest`) | All switches when `decisionMode: 'on'` | **128,000 B** | **Always on** | **Enabled** | **Enabled** (`typesafe_assets` + `box`) |
| **Localhost / LAN Server (`provider: 'local'`)** | `http://127.0.0.1:8009/v1/systemone` (`kev-latest` or custom) | All switches when `decisionMode: 'on'` *(loopback skips redaction; LAN uses redacted state)* | **16,000 B** | Parallel tools **on**; triage bounded to 16 KB | Bounded AX (`<=24` controls) | Safe vision (`box` only if `decisionBoxSupported: true`, else `llm_coordinate_target`) |
| **On-device WebGPU (`Compass VLD v6 2B` / `D1`)** | In-browser WebGPU worker | `auto`: `done`, `watch`, `completion`; `on`: all switches *(with `requiresIndependentSuccessConfirmation`)* | **16,000 B** | Parallel tools **on**; triage active only in `on` | Bounded AX in `on` | `webgpu_images`, `box: false` (coordinates escalate to Stage-2 LLM) |
| **No Decision Model / `decisionMode: 'off'`** | Main Stage-2 LLM only (`enabled: false`) | None (`done`..`semantic` all `false`) | N/A | **Parallel tool span execution still runs**; triage skipped | Skipped (Stage-2 LLM handles AX tools) | Skipped (Stage-2 LLM handles vision) |

> **Graceful Degradation:** When `capabilities.box === false` in Vision Mode, coordinate-requiring operations (`click_at`, `hover_at`, `zoom`) are omitted from Stage-1 choices and replaced by `llm_coordinate_target`, while non-coordinate vision operations (`scroll_at`, `wait`, `press_keys`, `go_back`, `read_page`, `done_ready`) still execute in Stage 1 without an LLM round-trip. When `capabilities.images === false`, Vision Mode runs skip Stage-1 cleanly and stay on Stage-2.

---

## 4. Complete Tool & Classifier Routing Matrix

### 4.1 Vision Mode ("Tesla Mode") — Stage-1 Decision-First Tools

| Tool | Stage-1 Decision Schema | Confidence & Safety Policy |
| --- | --- | --- |
| `click_at` | `operation: choice` + `target_box: box` on `assets.screen` → box center mapped via `VisionSession` (`pixel` or `0..1000` normalized) | `confidence >= 0.82` and `box_area >= 1.5%` (or already zoomed) → dispatch `click_at`. Mid confidence (`0.65..0.82`) or tiny target (`< 1.5%`) on unzoomed frame → **auto-upgrade to `zoom`**, then re-run `box` on zoom image `z<n>`. `< 0.65` → `llm_low_confidence`. |
| `hover_at` | `operation: choice` + `target_box: box` | Same confidence gate (`>= 0.82`) as `click_at`. |
| `zoom` | `operation: choice` (`zoom`) + `target_box: box` (padded by 8%, clamped to bounds) or auto-upgrade from `click_at` | Zoom image returned as `z<n>`; if `>= 280 px` and PNG/JPEG, fed directly to next Jev `box` turn. |
| `scroll_at` | `operation: choice(scroll_down\|up\|left\|right)` + `scroll_amount: choice(small\|medium\|large)` | Maps to `3`, `5`, or `10` wheel steps without an LLM call. |
| `wait` | `operation: choice(wait)` + `is_loading: noul` | `is_loading >= 0.7` → `wait(2 s)`, else `wait(1 s)`. |
| `press_keys` | `operation: choice(press_key)` + `key_choice: choice(Enter\|Escape\|Tab\|ArrowDown\|ArrowUp\|PageDown)` | Strictly closed allowlist of safe navigation/commit keys. |
| `go_back` / `read_page` | `operation: choice` | Direct dispatch when allowed by tool policy. |
| `take_screenshot` | Runtime `VisionSession` diff loop | Handled automatically after each batch; no LLM turn needed. |

### 4.2 Hybrid AX-Tree Mode ("Waymo Mode") — Stage-1 Decision-First Tools

| Tool | Stage-1 Decision Schema & Enhancements | Safety & Grounding Controls |
| --- | --- | --- |
| `get_accessibility_tree` | Expanded Jev snapshot captures up to **64** interactive controls (up from 24), `hasOpenDialog`, `scrollState`, `textExcerpt` (1,000 chars), and `hasMore` | Automatic pagination: when `hasMore: true`, `read_next_page` reuses exact `continuationArgs` (`page`, `tree_revision`) without an LLM turn. |
| `click_ax` / `click` | `operation: choice(click)` + `click_target: choice` across up to 64 observed controls | Preserves `documentToken`, `structure`, `signature` validation + `jev_validate_target` occlusion check before dispatch. |
| `set_field` / `type_ax` | `operation: choice(fill)` + `fill_target: choice` + `value_0..value_N: choice` + `submit_after_fill: noul` | Cached/literal values map directly to `set_field` or a single `browser_batch`. Uncached values escalate once to `llm_compose_values` then return to Stage 1. |
| `set_checked` | `operation: choice(check)` + `check_target: choice` + `check_state: choice(checked\|unchecked\|none)` | Idempotent checkbox state setting. |
| Native `<select>` (`type_ax`) | `operation: choice(select)` + `select_option: choice` | Maps exact observed option `{ ref, text }`. |
| `hover` | `operation: choice(hover)` + `hover_target: choice` | Reveals hover-only menus/tooltips before next snapshot. |
| `navigate` | `operation: choice(navigate_link)` + `link_target: choice` over up to 20 observed page links (`origin + pathname`) | Never invents URLs; only navigates to links observed in `snapshot.links`. Off-page URL discovery escalates to `llm_research_plan`. |
| `go_back` | `operation: choice(go_back)` | Direct back navigation when page is a dead end. |
| `press_keys` | `operation: choice(press_key)` + `key_choice: choice(CLOSED_SAFE_KEYS)` | Closed safe key allowlist only. |
| `scroll` | `operation: choice(scroll_up\|scroll_down)` | Respects `scrollState.canScrollUp` / `canScrollDown`. |
| `read_page` | `operation: choice(read_page \| read_next_page)` | Auto-continues `hasMore: true` prose windows using exact `continuationArgs`. |
| `wait_for_stable` | `operation: choice(wait)` | Settles dynamic DOMs (`timeout: 800, quietMs: 200`). |

### 4.3 Internal Classifier & Verifier Consolidation

1. **Turn-Start Parallel Bundle (`agent.js` `_routeAutoRunMode`):**
   - Evaluates `run_mode`, `plan_need`, and `research_intent` (`none | single_source | multi_source_parallel`) in **one single decision-model request** overlapped with initial page capture.
   - When `plan_need === 'direct'`, `try` mode skips the full `planner.js` LLM call.
2. **All 18 Semantic Language Decisions (`semantic-decisions.js`):**
   - `deletion_request`, `deletion_prerequisite`, `user_turn_kind`, `run_mode`, `plan_need`, `carousel_order`, `done_summary`, `page_read_scope`, `incomplete_task`, `sending_forbidden`, `calculation_request`, `carousel_control`, `status_message`, `workflow_state`, `control_effect`, `field_purpose`, `message_control`, `message_field`, `message_author`, `form_field_match`, `message_status`, `follow_state`, `home_instance`, `metadata_field`, `publication_field`, `review_thread_control`, `page_blocker`, `progress_action`, `control_repeat`, `missing_value` — all pass through the decision model first; multi-item batches run with bounded concurrency (`3`).
3. **Multimodal Completion & Watch Verification (`completion-runtime.js`, `scheduler.js`):**
   - When `capabilities.imageProtocol === 'typesafe_assets'`, `completion-runtime.js` attaches screenshots via `assets` + `TypeSafe-Danger-Zone-Images: true` so Jev 1.14 visually verifies completion alongside AX evidence.

### 4.4 Stage-2 Typed Escalation Taxonomy

Every non-direct decision outcome returns an explicit `stage2` escalation code:

| `stage2` Code | Trigger / Included Tools | Stage-2 LLM Execution Strategy |
| --- | --- | --- |
| `llm_compose_values` | Form fields require composing/extracting values (`set_field`, `type_ax`, `type_text`) or `chat_send` body not yet cached | Lightweight JSON-only LLM (`temperature: 0, maxTokens: 768`, no tool schemas). Returns values to Stage 1 for `browser_batch` mapping. |
| `llm_research_plan` | Task needs external URLs/search queries not present on current page (`fetch_url`, `research_url`, `delegate_research`) | Compact JSON-only LLM (`maxTokens: 400`, no tool schemas) emitting up to 5 `{ url, mode }` targets → executed in one parallel pool turn. |
| `llm_synthesize_answer` | Ask-mode Q&A, translation, summarization, comparison, or Act task `done_ready` verification & final response | Full Stage-2 answer synthesis (streaming in Ask; verified `done` summary in Act). |
| `llm_dev_or_code` | Dev tools (`execute_js`, `inject_css`, `patch_element`, `inspect_element_styles`, `read_console`, `inspect_network_requests`, `read_page_source`), complex `extract_data`, `calculate` | Full Stage-2 LLM turn with Dev/extraction schemas. |
| `llm_complex_ui` | `drag_drop`, `drag_at`, `iframe_*`, `promote_iframe`, `shadow_dom_query`, `upload_file`, `execute_webmcp_tool`, `solve_captcha`, `generate_image`, `schedule_*`, `download_*`, `scratchpad_write`, `progress_update` | Full Stage-2 LLM turn. |
| `llm_clarify_or_guard` | `clarify`, sensitive credential/payment/OTP pages (`hasSensitiveControls`), or hard-guard confirmations | Full Stage-2 LLM turn or direct WebBrain hard-guard confirmation card. |
| `llm_low_confidence` | Decision model confidence `< threshold`, malformed/timeout error, or unsupported snapshot | Single-step Stage-2 fallback; **context-scoped cooldown** only (re-arms automatically as soon as URL, DOM structure, or screen changes). |
| `llm_coordinate_target` | Vision Mode `click_at`/`hover_at`/`zoom` when active decision model lacks `box` capability | Single-step Stage-2 visual targeting LLM turn. |

---

## 5. Parallel Execution Architecture

Five distinct concurrency improvements remove serial wait chains:

1. **`_executeToolBatchInner` Contiguous Parallel Span Dispatcher (`parallel-tools.js`):**
   - Classifies every call via `isParallelSafeToolCall()`:
     - **Parallel-safe (`PARALLEL_SAFE_TOOLS`):** `fetch_url` (`GET`/`HEAD` without `replayRequestId`), `research_url`, `memory_search`, `memory_read`, `scratchpad_read`, `list_uploaded_files`, `read_uploaded_file`, `read_local_file`, `list_local_files`.
     - **Serial barriers:** All mutating/navigation tools, `calculate` (must keep sequential pure-calculation scope enforcement via `_pureCalculationToolBlock`), `browser_batch` children (must keep sequential stop-on-failure semantics), `POST`/`PUT`/`PATCH`/`DELETE` or `replayRequestId` network calls, `done`, `clarify`.
   - Contiguous parallel spans of length `>= 2` validate arguments and run deduplicated permission-gate checks per `(capability, host)` sequentially before launching workers concurrently, then push `tool_result` messages, run `_checkLoop`, and record traces in **exact original `tool_call_id` order**.
2. **Bounded `research_url` Hidden-Tab Pool (`network-tools.js`):**
   - `MAX_CONCURRENT_RESEARCH_TABS = 4` semaphore bounds concurrent background tabs, respects `AbortSignal` across queue wait / page load / hydration settle, and guarantees tab closure in `finally`.
3. **Single-Request Parallel Decision Fan-Out:**
   - One HTTP round-trip evaluates `operation` + `target/box` + `submit_after_fill` + `is_loading` + `value_0..N`, or `run_mode` + `plan_need` + `research_intent` concurrently inside the decision model.
4. **Concurrent Research Result Triage (`buildResearchTriageRequest`):**
   - When `>= 2` `fetch_url`/`research_url` pages return in a parallel batch and decision classifications are enabled, one decision request scores each page (`0..2`) and flags paywalled/blocked responses (`is_blocked_or_paywalled`), prepending an app-owned `[V50 Research Triage]` summary note before the Stage-2 synthesis LLM reads them.
5. **Concurrent `_semanticDecisions` Chunk Evaluation:**
   - Multi-chunk semantic classification batches run with bounded concurrency (`3`) instead of serial `for ... await`.

---

## 6. Safety, Guards, Privacy & Chrome/Firefox Parity

- **Hard Guards Untouched:** Every Stage-1 tool call enters `_executeToolBatch` and runs full pre-dispatch probes (`_detectLikelySubmitAction`, `credential-not-provided`, `deletion_request`, `recipient`, `social-publication-authorization-guard`, `visionDomProbe`, `_visionStabilityBlock`).
- **Sensitive Pages Never Outsourced:** Any snapshot with `hasSensitiveControls === true` (password, OTP, CVV, IBAN, file inputs, credential labels) or tasks matching sensitive-task patterns bypass Stage-1 and escalate immediately.
- **Untrusted Content Boundaries:** All page text, links, and fetched research pages sent to decision models are redacted (`redactSystemOneText`) and wrapped (`wrapSystemOneData`).
- **Privacy-Safe Trace Telemetry (`trace/privacy.js`):** Only allowlisted enum strings (`decision`, `reason`, `model`, `phase`, `engine`, `modality`, `outcome`, `stage2`, `protocol`), bounded numbers (`boxConfidence`), booleans (`autoZoomed`), and `parallel_batch` counts (`toolCount`, `concurrency`, `wallMs`, `triageUsed`, `tools`) are retained—never raw URLs, page text, or prompts.
- **Chrome / Firefox Parity:** `systemone-judge.js`, `systemone-fast.js`, `systemone-evidence.js`, `semantic-decisions.js`, `parallel-tools.js`, `decision-router.js`, `decision-vision.js`, `completion-verifier.js`, `completion-runtime.js`, `vision-runtime.js`, and `accessibility-tree.js` remain **byte-identical** across `src/chrome/` and `src/firefox/`. Platform-specific `decision-config.js` preserves Chrome's `fetchWithFallback` offscreen proxy and `webgpu_chat`.

---

## 7. Phased Delivery & Stacked PR Plan

| Phase | Branch (Parent) | Scope | Primary Verification Gate |
| --- | --- | --- | --- |
| **Phase 0** | `feat/v50` (`main`) | Live Jev 1.14 smoke check + `docs/v50-decision-first-architecture.md` + cross-links | `git diff --check` |
| **Phase 1** | `feat/v50-phase1` (`feat/v50`) | `jev-1.14.0` client, `box` + `assets` + `Long-Context`, provider capabilities, `completion-runtime` vision, parallel semantic chunks, `research_intent` | `test/v50-decision-capabilities.mjs`, `npm run test:systemone`, `test/auto-mode*.mjs` |
| **Phase 2** | `feat/v50-phase2` (`feat/v50-phase1`) | `parallel-tools.js`, `_executeToolBatchInner` parallel span runner, `researchUrl` 4-tab pool, decision research triage, `tools.js` guidance | `test/v50-parallel-tools.mjs`, `npm run test:browser-batch`, `test/network-lifecycle.mjs` |
| **Phase 3** | `feat/v50-phase3` (`feat/v50-phase2`) | 64-control AX snapshot + links/scroll/excerpt, `decision-router.js`, 8 typed `stage2` escalations, `_v50PrepareResearchPlan`, auto-pagination | `test/v50-ax-router.mjs`, `npm run test:systemone:fast` |
| **Phase 4** | `feat/v50-phase4` (`feat/v50-phase3`) | `decision-vision.js`, `VisionSession` decision frame + WebP→JPEG re-encode, `box` → `click_at`/`hover_at`/`zoom`, auto-zoom confidence gate, non-`box` graceful fallback | `test/v50-vision-router.mjs`, `test/vision-mode*.mjs` |
| **Phase 5** | `feat/v50-phase5` (`feat/v50-phase4`) | `trace/privacy.js` V50 scalar telemetry, `test/jev/benchmark.mjs`, Chrome/Firefox parity assertions, full regression run | `test/v50-trace-telemetry.mjs`, `npm run test:shard:quick`, `npm run test:shard:runtime-unit` |
