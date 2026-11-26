# Tool dependency graph generator

Reads a toolkit catalog and writes `dependency_graph.json`: for every tool input that another tool can supply, an edge `producer → consumer` labelled with the input. Node ids are the catalog's own slugs. Tested on the provided GitHub catalog (893 tools) and on a small synthetic non-GitHub catalog. The original brief is [at the bottom](#original-brief).

Every number below was produced by running the commands in this file on the committed code. To check them, run the commands yourself; the judgments are cached in the repo, so the eval works offline.

## At a glance

| | Value | Command |
|---|---|---|
| Nodes / edges | 893 / 2,341 | `npm run selfcheck` |
| Node ids that are catalog slugs | 100% (`provenance_ratio: 1`) | `npm run selfcheck` |
| Tools with at least one edge | 828 (65 have none) | `npm run selfcheck` |
| Brief's two examples present | yes, both | `npm test` |
| Tests | 9 pass, 0 fail | `npm test` |
| **Precision**, random edges, weighted by edge kind | **91.5%** | `npm run eval` |
| **Recall**, random required inputs that some tool can supply | **66/68 = 97.1%** | `npm run eval` |
| Recall, counting every valid producer rather than one per input | 35.5% (capped by design) | `npm run eval` |
| Precursors the catalog's own descriptions name | 3/7 found | `npm run eval` |

The precision and recall come from an LLM judge, not human labels. Read [weaknesses](#weaknesses) before relying on them.

## Run it

```bash
npm install --legacy-peer-deps                        # build step from generator.json
node --import tsx src/generate.ts github_catalog.json # writes dependency_graph.json and graph.html
npm run selfcheck   # the assessment's shape check
npm test            # correctness tests (offline)
npm run eval        # accuracy evaluation (offline from cache)
```

| Variable | Effect |
|---|---|
| `LITMUS_API_URL`, `LITMUS_ASSESSMENT_TOKEN` | Enable the LLM pass (also read from `.env`). Without them the generator still produces a full graph from schema matching alone. |
| `DEPGRAPH_NO_LLM=1` | Use cached LLM verdicts only; never call the API. |
| `DEPGRAPH_SCHEMA_ONLY=1` | Skip the LLM pass entirely, cache included. |
| `EVAL_OFFLINE=1` | The eval uses only cached judgments. |

On the GitHub catalog every LLM verdict is cached (458 parameter groups), so a run takes under a second. On a new toolkit the generator calls `openai/gpt-4o` about once per 10 parameter groups. If a call fails, it falls back to schema matching for those groups.

## Output

```json
{ "from": "GITHUB_LIST_PULL_REQUESTS", "to": "GITHUB_MERGE_A_PULL_REQUEST", "label": "pull_number",
  "kind": "lookup", "via": "pull_requests[].number", "filters": ["base", "head", "state"],
  "confidence": 0.98, "source": "llm" }
```

| Field | Meaning |
|---|---|
| `from`, `to`, `label` | The shape the brief asks for. |
| `kind` | `lookup`: find an existing entity (1,006 edges).<br>`create`: make a new entity and use its id (185).<br>`context`: inputs nearly every tool needs (`owner`, `repo`, `org`, `username`), with one canonical producer each (1,150). |
| `via` | Where in the producer's output the value is. |
| `filters` | Optional inputs that narrow a lister's results (on 1,337 edges). This is how the brief's branch-name case is modelled: list PRs filtered by `head`, take `number`, merge. |
| `confidence` | Based on what the match rests on: the producer's own field 0.9, a nested object 0.75, the field name only 0.6, the tool name only 0.45. It gets +0.08 if the LLM agreed. |
| `source` | `llm` (2,150 edges) or `schema` (191). |

Each node also has `service` (86 distinct) and `user_inputs`: the required inputs no tool supplies, so the agent must ask the user (232 tools have some).

The generator also writes `graph.html`, a self-contained viewer: search, filter by service, click a tool to see what it needs and what it unlocks.

## How it works

1. **`src/lib/catalog.ts`** reads each tool's slug (verb, resource), its inputs (which are entity references and which are free text), and its output schema. The output schema is flattened to fields, each tagged with the object that owns it.
2. **`src/lib/match.ts`** finds, for each referenced input (e.g. `issue_number`), the tools whose output has that field on the right entity (`issues[].number`). Producers are ranked by role, shared scope and how many of the consumer's inputs they also supply. Sibling entities are told apart, e.g. a check run's id is not offered for a workflow run's `run_id`.
3. **`src/lib/llm.ts`** (optional) has `gpt-4o` keep or reject each short candidate list. It cannot add tools. Verdicts are cached in `llm_cache.json`.
4. **`src/generate.ts`** picks the edges, adds creator precursors back, gives context inputs one producer each, removes cycles (5 edges dropped on GitHub), and writes the output files.
5. Nothing is specific to GitHub. `npm test` also runs a 15-tool synthetic catalog and checks that the output changes when the catalog does.

## How accuracy is measured

**`npm run eval` is the accuracy measure.** It is designed so the author cannot pick the cases:

- **Fixed in advance.** The seed, sample sizes and prompts were committed in `d8fe2cf` before any judgment was collected.
- **Precision:** 120 randomly chosen edges (60 lookup, 30 create, 30 context), weighted back to each kind's share of the graph.
- **Independent judge.** `anthropic/claude-sonnet-4.5`, not the generator's `gpt-4o`, sees only the two tools' schemas, never the generator's score or chosen field.
- **Judge checks.** 30 look-alike non-edges are mixed in unlabelled, and a second judge (`google/gemini-2.5-flash`) labels the same items.
- **Recall:** 80 random (tool, required input) pairs from the whole catalog, not from the graph. A judge proposes producers from the list of all slugs without seeing the graph. Every proposed and every generated producer is then verified the same way as in the precision check.
- **Documented precursors:** tools named in the catalog's own descriptions as the way to get an input ("use X to get the id first"), extracted by a fixed rule.
- **Audit trail.** Every verdict and its reason is in `eval/results.json`.

**`test/gold/github.json` is not an accuracy measure.** It holds 22 expected edges, 7 forbidden look-alikes and 3 user inputs that the author picked after seeing the output. It is a regression check in `npm test`: it catches changes that break known-good behaviour, but says nothing about the graph as a whole.

## Results

**Precision** (95% Wilson intervals):

| Kind | Edges in graph | Judged correct | Precision |
|---|---|---|---|
| lookup | 1,006 | 55 / 60 | 91.7% [81.9–96.4] |
| create | 185 | 30 / 30 | 100% [88.6–100] |
| context | 1,150 | 27 / 30 | 90.0% [74.4–96.5] |
| **weighted** | 2,341 | | **91.5%** |

**Judge checks:**
- **Look-alikes accepted:** 5 of the 30 non-edges, 16.7% [7.3–33.6]. Each is either judge leniency or a real edge the graph misses.
- **Agreement with the second judge:** 94.0%, Cohen's kappa 0.82.

**Recall:**

| Measure | Value |
|---|---|
| Sampled inputs with at least one verified producer | 68 / 80 |
| … where the graph has a verified producer | 66 / 68 = 97.1% [89.9–99.2] |
| … for `owner`, `repo`, `org`, `username` only | 48 / 49 |
| … for all other inputs | 18 / 19 |
| Verified producers the graph contains (edge level) | 35.5% [29.4–42.0] |
| Inputs with no verified producer that the graph also leaves to the user | 10 / 12 |

Edge-level recall is low by design: the graph keeps at most about 3 producers per input, and 1 for context inputs.

## Known generator errors (found by the eval)

| Problem | Edges |
|---|---|
| **Secret types mixed up** across Actions, Dependabot and Codespaces | `LIST_ORG_SECRETS_WITHOUT_VALUES → LIST_SELECTED_REPOSITORIES_FOR_AN_ORGANIZATION_SECRET` (Dependabot secret into a Codespaces tool)<br>`LIST_ORGANIZATION_SECRETS → REMOVE_REPO_FROM_ORG_SECRET_WITH_SELECTED_VISIBILITY` (Actions secret into a Dependabot tool) |
| **GraphQL node ids confused with REST ids** | `LIST_PULL_REQUESTS → MARK_PULL_REQUEST_READY_FOR_REVIEW` [`pull_request_id`]: needs a node id, gets the numeric `id`<br>`LIST_ORGANIZATION_PROJECTS → CHECK_TEAM_PERMISSIONS_FOR_A_PROJECT` [`project_id`]: string id from new Projects, integer id needed for classic projects |
| **An update's `name` treated as a lookup** | `LIST_DEPLOYMENT_BRANCH_POLICIES → UPDATE_A_DEPLOYMENT_BRANCH_POLICY` [`name`]: the input is the new pattern |
| **Org-level producer feeding a user- or repo-level tool** | `LIST_SELF_HOSTED_RUNNERS_FOR_AN_ORGANIZATION → SET_REPO_RUNNER_LABELS`<br>`CREATE_VIEW_FOR_USER_PROJECT → LIST_ORG_PROJECT_VIEW_ITEMS` |
| **Guessed from the tool name only** | `LIST_GITHUB_PAGES_BUILDS → GET_GITHUB_PAGES_BUILD` [`build_id`]: the output has no id field |
| **Documented precursors missed** (4 of 7) | `LIST_ENVIRONMENT_CUSTOM_DEPLOYMENT_RULES → CREATE_DEPLOYMENT_PROTECTION_RULE`<br>`GET_A_TREE → GET_RAW_REPOSITORY_CONTENT`<br>`LIST_ORG_RESOURCE_ACCESS_TOKENS → UPDATE_TOKEN_ORG_ACCESS`<br>`GET_REPOSITORY_CONTENT → DOWNLOAD_A_REPOSITORY_ARCHIVE_ZIP` |
| **Missed input** | `CREATE_A_RELEASE.tag_name`: the judge verified `GET_A_TAG` as a producer; the graph has none |

## Known judge errors

- **`LIST_REPOSITORIES` supplying `owner` via `repositories[].owner.login`.** The judge accepts this 25 times and rejects it 4 times, with muddled reasons. The second judge accepts the 3 rejections in the precision sample. These 3 are the entire context-precision loss, and the 4th causes the `GET_A_BRANCH.owner` recall miss.
- **`thread_id`: string vs integer.** Both judges reject `LIST_REPO_NOTIFICATIONS_FOR_AUTH_USER → GET_A_THREAD` and `→ DELETE_A_THREAD_SUBSCRIPTION` because the notification `id` is a string and `thread_id` is an integer. But the consumer's own input description says the thread id is "typically obtained from a list of notifications", and its examples are strings. It is the same value.
- **Effect on the numbers.** Counting these 5 precision items as correct would give 97.9% weighted precision. That figure is the author's own re-reading, so treat it with suspicion. The headline stays at the measured 91.5%.

## Weaknesses

- **No human labels.** The reference answers come from one LLM judge. The look-alike check and the second judge measure that judge, but they don't replace people.
- **The judge is noisy.** Changing only how schemas were presented (see the history below) flipped verdicts on items unrelated to that change. That noise is comparable to the intervals above.
- **Small samples.** Recall on inputs other than `owner`/`repo`/`org`/`username` rests on 19 cases, and the documented-precursor check on 7.
- **Pooled recall.** Recall can only count producers that either the graph or the blind judge proposed.
- **Context inputs dominate.** They are 1,150 of 2,341 edges (49%). They're correct but uninformative, so `kind` lets you filter them out and the viewer hides them by default.
- **The LLM shapes most edges.** 2,150 of 2,341 edges went through `gpt-4o`. On a new toolkit the output depends on live API calls; it falls back to schema matching if they fail.
- **Only two catalogs tested:** GitHub and one 15-tool synthetic catalog.
- **65 tools have no edges.** Most are genuinely standalone (`GET_THE_ZEN_OF_GITHUB`) or need only user input (search queries, new names, tokens).
- **Tracked output file.** `dependency_graph.json` is committed, so every generator run shows it as modified in git.

## Eval history

- `d8fe2cf`: protocol committed before any judging.
- `9021fda`: first run gave weighted precision 92.7% (lookup 86.7%, create 80.0%, context 100%). The tool cards were cut at 70 output fields, which hid `CREATE_A_PULL_REQUEST.number` and `GET_PULL_REQUESTS` `pull_requests[].number` from the judge and caused 9 false rejections. Kept in `eval/results.v1.json`.
- `bc8556c`: cards now list top-level fields first. This amendment also accidentally changed the look-alike and recall samples.
- `2113a81`: corrected, so all samples match the first run.
- `32811fc`: corrected run on the original samples.
- `49e3f86`: 91 cached judgments were re-run to complete the offline cache. One verdict changed (`GET_A_REPOSITORY → CHECK_PRIVATE_VULNERABILITY_REPORTING_STATUS` from no to yes, a producer the graph doesn't use), which moved edge-level recall from 35.6% to 35.5%.

## Repository map

| Path | What |
|---|---|
| `src/generate.ts`, `src/lib/` | Generator |
| `dependency_graph.json`, `graph.html` | Output for `github_catalog.json` |
| `llm_cache.json` | Cached `gpt-4o` verdicts used by the generator |
| `test/` | `npm test`, the regression set in `gold/github.json`, the synthetic catalog fixture |
| `eval/` | `npm run eval`, judge cache, results of both runs |

## Original brief

<details>
<summary>Expand the assignment brief (unchanged copy of README.md)</summary>

# build a tool dependency graph generator (60-120 mins)

we care about the quality and structure of the dependency relationships you discover

some actions need precursor actions before being able to execute them

a concrete example

1. the tool `GITHUB_CREATE_AN_ISSUE_COMMENT` which needs an `issue_number`
2. which can be got by `GITHUB_LIST_REPOSITORY_ISSUES` as an example, there could be other ways to get an `issue_number` too

a second more dense exmaple
the merge tool `GITHUB_MERGE_A_PULL_REQUEST` needs a `pull_number`, if you only have a branch name you first list the pull requests with `GITHUB_LIST_PULL_REQUESTS` to find the matching one and then you can merge it

when we agentically execute actions inside composio, we need to know either what info to get from the user or what other action we should take before we execute the action.

you are supposed to build a program that generates this dependency graph — a generator that reads a toolkit's tool catalog and outputs the graph, instead of hand-writing it

to keep this limited in scope, we give you [Github](https://docs.composio.dev/toolkits/github) as an example toolkit to build and test against — but your generator should generalize: it reads a toolkit's catalog and produces the graph, so it works for any toolkit, not just this one

the final submission should be a visualized dependency graph where i can see connection (this is not super important just should exist for me to see if graph with edges and nodes)

## deliverable

commit a **generator** at the repo root — a program that produces a `dependency_graph.json` from a toolkit's catalog. we run it: your generator is called with the path to a toolkit's catalog as a command-line argument (e.g. `node src/generate.ts path/to/catalog.json`), and it writes `dependency_graph.json` at the repo root (declare build/run in `generator.json`). it must read the catalog it's given, not hardcode a fixed graph. the graph shape our checks read:

```json
{
  "nodes": [{ "id": "GITHUB_CREATE_AN_ISSUE", "service": "issues" }],
  "edges": [{ "from": "GITHUB_LIST_REPOSITORY_ISSUES", "to": "GITHUB_CREATE_AN_ISSUE_COMMENT", "label": "issue_number" }]
}
```

- each edge is `producer -> consumer`; `label` is the id/field the producer supplies (e.g. `issue_number`, `pull_number`).
- use Composio's tool slugs for node ids (e.g. `GITHUB_CREATE_AN_ISSUE`), taken from the catalog you were given.
- also commit a visualization (nodes + edges you can see) and the tool catalog you use.

## get started

1. the GitHub tool catalog is already provided at `github_catalog.json` — no api key needed.
2. write your generator in `src/generate.ts` to read a toolkit's catalog and produce the graph. run `npm run selfcheck` to try it on `github_catalog.json` as you iterate.
3. use node/tsx or python (`bun` isn't guaranteed when we run your generator).

for language models, use the **AI API credentials** (a Base URL and API key) shown on your Litmus assessment page. they work with the OpenAI SDK: point the client's `baseURL`/`base_url` at that url and pass the key, and call an allowed model such as `openai/gpt-4o`. your usage counts against the assessment's token budget.

you can implement this with whatever language you want, feel free to use language models and coding tools

## submit

once you are done, run `litmus submit` from your assessment folder. make sure your generator (see **deliverable** above) is committed.

## activity tracking

your work is tracked automatically while you work (file changes, git history, and AI-tool prompts) and included when you `litmus submit`. there is nothing to run, just commit often.

NOTE:  Feel free to use LLM, you will be judged by the quality of output, eval...

</details>
