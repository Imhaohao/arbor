import assert from "node:assert/strict";
import {
  AGENT_BLACKBOARD_DEFAULT_READ_LIMIT,
  AGENT_BLACKBOARD_MAX_RAW_BODY_CHARS,
  AGENT_BLACKBOARD_PAGE_CHARS,
  containsCredentialLikeMaterial,
  isAssignedDagCollaborator,
  openAgentBlackboardEntry,
  parseAgentBlackboardAppendRequest,
  parseAgentBlackboardReadRequest,
  safeBlackboardText,
  selectAgentBlackboardEntries,
  toAgentBlackboardStoredEntry,
} from "./agent-blackboard-core";

assert.equal(AGENT_BLACKBOARD_MAX_RAW_BODY_CHARS, 12_000);

assert.deepEqual(parseAgentBlackboardReadRequest({ dag_id: "dag-1", node_id: "edit" }), {
  dag_id: "dag-1",
  node_id: "edit",
  limit: AGENT_BLACKBOARD_DEFAULT_READ_LIMIT,
});
assert.equal(
  parseAgentBlackboardReadRequest({
    dag_id: "dag-1",
    node_id: "edit",
    namespace: "Artifacts/Media",
    limit: 4,
  }).namespace,
  "artifacts/media",
);
assert.throws(() =>
  parseAgentBlackboardReadRequest({ dag_id: "dag-1", node_id: "edit", limit: 51 }),
);
assert.throws(() =>
  parseAgentBlackboardReadRequest({
    dag_id: "dag-1",
    node_id: "edit",
    unexpected: true,
  }),
);
assert.throws(() =>
  parseAgentBlackboardReadRequest({
    dag_id: "dag-1",
    node_id: "edit",
    namespace: "system",
  }),
);

const textRequest = parseAgentBlackboardAppendRequest({
  dag_id: "dag-1",
  node_id: "edit",
  entry: {
    type: "text",
    kind: "observation",
    text: "  The source video is ready.  ",
    namespace: "handoff/video",
    confidence: 0.8,
  },
});
assert.deepEqual(toAgentBlackboardStoredEntry(textRequest), {
  kind: "observation",
  namespace: "handoff/video",
  content: "The source video is ready.",
  content_format: "text",
  content_type: "text/plain",
  confidence: 0.8,
});

const artifactRequest = parseAgentBlackboardAppendRequest({
  dag_id: "dag-1",
  node_id: "generate",
  entry: {
    type: "artifact_reference",
    artifact_id: "media:abc-123",
    media_type: "Video/MP4",
    label: "Vertical source video",
  },
});
assert.deepEqual(toAgentBlackboardStoredEntry(artifactRequest), {
  kind: "artifact",
  namespace: "artifacts",
  artifact_id: "media:abc-123",
  content:
    '{"type":"artifact_reference","version":1,"artifact_id":"media:abc-123","media_type":"video/mp4","label":"Vertical source video"}',
  content_format: "json",
  content_type: "application/vnd.arbor.artifact-reference+json",
  confidence: 1,
});
assert.throws(() =>
  parseAgentBlackboardAppendRequest({
    dag_id: "dag-1",
    node_id: "generate",
    entry: {
      type: "artifact_reference",
      artifact_id: "https://cdn.example/video.mp4?token=secretsecret",
      media_type: "video/mp4",
    },
  }),
);
assert.throws(() =>
  parseAgentBlackboardAppendRequest({
    dag_id: "dag-1",
    node_id: "generate",
    entry: {
      type: "text",
      kind: "result",
      text: "access_token=secretsecret",
    },
  }),
);
assert.throws(() =>
  parseAgentBlackboardAppendRequest({
    dag_id: "dag-1",
    node_id: "generate",
    entry: { type: "text", kind: "decision", text: "Control the workflow." },
  }),
);

assert.equal(containsCredentialLikeMaterial("Bearer abcdefghijklmnop"), true);
assert.equal(containsCredentialLikeMaterial("Normal editing guidance"), false);
assert.equal(
  safeBlackboardText("password=correct-horse-battery-staple"),
  "[redacted: credential-like content]",
);

assert.equal(
  isAssignedDagCollaborator({
    agentId: "clueso",
    nodeId: "edit",
    nodes: [
      { node_id: "generate", assigned_agent_id: "higgsfield" },
      { node_id: "edit", assigned_agent_id: "clueso" },
    ],
  }),
  true,
);
assert.equal(
  isAssignedDagCollaborator({
    agentId: "unassigned",
    nodeId: "edit",
    nodes: [{ node_id: "edit", assigned_agent_id: "clueso" }],
  }),
  false,
);

const rows = [
  {
    dag_id: "dag-1",
    _id: "secret",
    node_id: "generate",
    agent_id: "higgsfield",
    kind: "observation",
    namespace: "system",
    content: "internal",
    confidence: 1,
    created_at: 4,
  },
  {
    dag_id: "dag-1",
    _id: "artifact",
    node_id: "generate",
    agent_id: "higgsfield",
    kind: "artifact",
    namespace: "artifacts",
    content:
      '{"type":"artifact_reference","version":1,"artifact_id":"media:abc-123","media_type":"video/mp4"}',
    content_type: "application/vnd.arbor.artifact-reference+json",
    confidence: 0.9,
    created_at: 3,
  },
  {
    dag_id: "dag-1",
    _id: "redacted",
    agent_id: "legacy",
    kind: "result",
    namespace: "research",
    content: "api_key=legacy-secret-value",
    confidence: 2,
    created_at: 2,
  },
  {
    dag_id: "dag-1",
    _id: "older",
    agent_id: "worker",
    kind: "result",
    namespace: "research",
    content: "Older result",
    confidence: 0.5,
    created_at: 1,
  },
];
const selected = selectAgentBlackboardEntries({ rows, limit: 2 });
assert.equal(selected.length, 2);
assert.equal(selected[0]?.entry_id, "artifact");
assert.deepEqual(selected[0]?.value, {
  type: "artifact_reference",
  version: 1,
  artifact_id: "media:abc-123",
  media_type: "video/mp4",
});
assert.deepEqual(selected[1]?.value, {
  type: "text",
  text: "[redacted: credential-like content]",
  total_chars: 35,
});
assert.equal(selected[1]?.confidence, 1);
assert.deepEqual(
  selectAgentBlackboardEntries({ rows, namespace: "research", limit: 1 })[0]?.value,
  { type: "text", text: "[redacted: credential-like content]", total_chars: 35 },
);

console.log("agent-blackboard-core tests passed");

// Opening one note by its link.
const openRequest = parseAgentBlackboardReadRequest({
  dag_id: "dag-1",
  node_id: "edit",
  ref: "bb://dag-1/handoff/video/entry-9",
  offset: 6000,
});
assert.deepEqual(openRequest.open, { entry_id: "entry-9", offset: 6000 });
for (const bad of [
  { ref: "bb://dag-2/research/entry-9" },
  { ref: "https://example.com/entry-9" },
  { ref: "bb://dag-1/entry-9" },
  { ref: "bb://dag-1/research/entry-9", limit: 5 },
  { ref: "bb://dag-1/research/entry-9", offset: -1 },
  { offset: 10 },
]) {
  assert.throws(
    () => parseAgentBlackboardReadRequest({ dag_id: "dag-1", node_id: "edit", ...bad }),
    /./,
    JSON.stringify(bad),
  );
}

const longRow = { ...rows[3], _id: "long", content: "" };
// Plain text, heavily escaped text, and emoji that can fall on a page edge.
for (const content of [
  "abcdefghij".repeat(1_600),
  '"a"\n'.repeat(4_000),
  `${"a".repeat(AGENT_BLACKBOARD_PAGE_CHARS - 1)}${"\u{1F600}".repeat(4_000)}`,
]) {
  let reassembled = "";
  let nextOffset: number | undefined = 0;
  while (nextOffset !== undefined) {
    const view = openAgentBlackboardEntry({ ...longRow, content }, nextOffset);
    assert.ok(view && view.value.type === "text");
    assert.ok(view.value.text.isWellFormed(), "never splits an emoji");
    assert.ok(JSON.stringify({ entries: [view] }).length < 8_000, "fits the harness cap");
    reassembled += view.value.text;
    nextOffset = view.value.next_offset;
  }
  assert.equal(reassembled, content);
}
assert.equal(openAgentBlackboardEntry(rows[0], 0), null, "system notes stay hidden");

// A credential that straddles a page boundary is still redacted.
const straddling = {
  ...longRow,
  content: `${"a ".repeat(AGENT_BLACKBOARD_PAGE_CHARS / 2 - 5)}password=correct-horse-battery`,
};
const straddled = openAgentBlackboardEntry(straddling, 0);
assert.ok(straddled?.value.type === "text");
assert.equal(straddled.value.text, "[redacted: credential-like content]");
