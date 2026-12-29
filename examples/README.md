# QA.army CLI examples

`TESTER.md` contains shared instructions. `tests/` contains durable
plain-language scenarios, `prompts/` contains an ad hoc Test-generation
brief, and `signup.test.json` contains a full `SaveTestRequest` payload.

Create a durable Test from a `SaveTestRequest` JSON payload:

```bash
qa-army create test --project prj_... --input '{"name":"Smoke","enabled":true,"allow_web_search":false,"deep_thinking":false,"steps":[{"type":"assert","instruction":"Heading visible","enabled":true}]}' --json
```

Run it in QA.army cloud:

```bash
qa-army tests run --test tst_... --wait --json
```
