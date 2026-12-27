// 取自阶段0原生 JSONL 对照夹具；仓库内不依赖旧目录或真实 Pi profile。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, PUBLISHED_FILE_TYPE } from '@pi-air/protocol/session';
import { TIMELINE_MARKER_NAME } from '../dist/worker/timeline/marker.js';
import { TimelineRuntime } from '../dist/worker/timeline/runtime.js';
import { systemTimelineEvent } from '../dist/worker/timeline/system_event.js';

const check = (label, condition, detail) => assert.ok(condition, detail === undefined ? label : `${label}: ${detail}`);

function json(value) {
  return JSON.stringify(value);
}

function messageUser(text, timestamp) {
  return { role: "user", content: text, timestamp };
}

function messageAssistant(text, timestamp) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", api: "probe-api", provider: "probe-provider", model: "probe-model", timestamp };
}

function messageAssistantPublish(path, timestamp) {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-pub-confirmed", name: "publish_file", arguments: { path } }],
    stopReason: "toolUse",
    api: "probe-api",
    provider: "probe-provider",
    model: "probe-model",
    timestamp,
  };
}

function messageToolResult(publicationId, timestamp) {
  return {
    role: "toolResult",
    toolCallId: "call-pub-confirmed",
    toolName: "publish_file",
    content: [{ type: "text", text: "Published" }],
    isError: false,
    details: { publication_id: publicationId },
    timestamp,
  };
}

function markerUser(groupId, senderRef) {
  return { version: 2, group_id: groupId, kind: "user", origin: "pwa", delivery: "normal", sender_ref: senderRef };
}

function markerAssistant(groupId) {
  return { version: 2, group_id: groupId, kind: "assistant" };
}

function markerRunEnd(groupId, status) {
  return { version: 2, group_id: groupId, kind: "run_end", status };
}

function rawEntries(file) {
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function buildNativeFixture(SessionManager, workDir, sessionDir) {
  const manager = SessionManager.create(workDir, sessionDir);
  const sessionId = manager.getSessionId();
  const sourcePath = join(workDir, "成果.txt");
  const hiddenSourcePath = join(workDir, "unconfirmed.txt");

  const userMarkerId = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerUser("group-main", "owner-a"));
  const userMessageId = manager.appendMessage(messageUser("历史第一条", 101));
  const assistantMarkerId = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerAssistant("group-main"));
  const assistantMessageId = manager.appendMessage(messageAssistant("历史回答", 102));
  const runEndId = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerRunEnd("group-main", "complete"));
  const compactionId = manager.appendCompaction("合成压缩摘要", userMessageId, 1234, { source: "history-probe" }, false);
  const mainLeafAfterCompaction = manager.getLeafId();

  // 真实树分支：从第一条用户消息再长出一支，随后回到主叶。该支必须留在原始 JSONL、但不进入正式事件。
  manager.branch(userMessageId);
  const leakedUserMessageId = manager.appendMessage(messageUser("另一分支不应泄露", 201));
  const leakedAssistantMessageId = manager.appendMessage(messageAssistant("另一分支回答", 202));
  manager.branch(mainLeafAfterCompaction);

  const attachmentMetadata = {
    version: 1,
    client_request_id: "request-attachment-1",
    sender_ref: "owner-a",
    text: "看附件",
    attachments: [{
      attachment_id: "attachment-1",
      file_name: "附件图.png",
      mime_type: "image/png",
      byte_length: 4,
      sha256: "a".repeat(64),
    }],
  };
  const attachmentMetadataId = manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, attachmentMetadata);
  const attachmentMarkerId = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerUser("group-attachment", "owner-a"));
  const attachmentMessageId = manager.appendMessage(messageUser("原始附件正文", 301));
  const attachmentBindingId = manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, {
    version: 1,
    client_request_id: "request-attachment-1",
    sender_ref: "owner-a",
    message_id: attachmentMarkerId,
  });

  const publishMarkerId = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerAssistant("group-publish"));
  manager.appendCustomEntry("pi-reach:timeline-v2", markerAssistant("third-party"));
  const publishAssistantMessageId = manager.appendMessage(messageAssistantPublish(sourcePath, 401));
  const publicationCustomId = manager.appendCustomEntry(PUBLISHED_FILE_TYPE, {
    source_path: sourcePath,
    file_name: "成果.txt",
    mime_type: "text/plain",
    byte_length: 0,
    tool_call_id: "call-pub-confirmed",
    group_id: "group-publish",
  });
  const publicationResultId = manager.appendMessage(messageToolResult(publicationCustomId, 402));

  // 第二条发布 custom 没有成功的原生 toolResult，不能出现在正式事件中。
  const unconfirmedPublicationId = manager.appendCustomEntry(PUBLISHED_FILE_TYPE, {
    source_path: hiddenSourcePath,
    file_name: "unconfirmed.txt",
    mime_type: "text/plain",
    byte_length: 0,
    tool_call_id: "call-pub-unconfirmed",
    group_id: "group-publish",
  });

  const file = manager.getSessionFile();
  check("native fixture has session file", typeof file === "string");
  const raw = rawEntries(file);
  check("native fixture header is first line", raw[0]?.type === "session" && raw[0]?.id === sessionId);
  check("native fixture persisted all expected ids", [userMarkerId, userMessageId, assistantMarkerId, assistantMessageId, runEndId, compactionId,
    leakedUserMessageId, leakedAssistantMessageId, attachmentMetadataId, attachmentMarkerId, attachmentMessageId, attachmentBindingId,
    publishMarkerId, publishAssistantMessageId, publicationCustomId, publicationResultId, unconfirmedPublicationId]
    .every((id) => raw.some((entry) => entry.id === id)));
  check("native fixture is a real tree branch", raw.filter((entry) => entry.parentId === userMessageId).length >= 2);
  check("native fixture raw JSONL contains source_path", readFileSync(file, "utf8").includes("source_path"));
  check("native fixture raw JSONL contains both publication customs",
    raw.some((entry) => entry.id === publicationCustomId && entry.type === "custom")
      && raw.some((entry) => entry.id === unconfirmedPublicationId && entry.type === "custom"));
  check("native fixture branch leaf restored", manager.getBranch().at(-1)?.id === unconfirmedPublicationId);
  check("native fixture current branch excludes leaked branch",
    !manager.getBranch().some((entry) => entry.id === leakedUserMessageId || entry.id === leakedAssistantMessageId));

  return {
    file, sessionId, sourcePath, hiddenSourcePath,
    ids: {
      userMarkerId, userMessageId, assistantMarkerId, assistantMessageId, runEndId, compactionId,
      leakedUserMessageId, leakedAssistantMessageId, attachmentMetadataId, attachmentMarkerId, attachmentMessageId,
      attachmentBindingId, publishMarkerId, publishAssistantMessageId, publicationCustomId, publicationResultId,
      unconfirmedPublicationId,
    },
  };
}

function assertFormalEvents(label, events, fixture) {
  const ids = events.map((event) => event.event_id);
  const expectedIds = [
    fixture.ids.userMarkerId,
    fixture.ids.assistantMarkerId,
    fixture.ids.runEndId,
    fixture.ids.compactionId,
    fixture.ids.attachmentMetadataId,
    fixture.ids.attachmentMarkerId,
    fixture.ids.attachmentBindingId,
    fixture.ids.publishMarkerId,
    fixture.ids.publicationResultId,
    fixture.ids.publicationCustomId,
  ];
  check(`${label}: ids and order`, isDeepStrictEqual(ids, expectedIds), `${json(ids)} != ${json(expectedIds)}`);
  check(`${label}: seq`, isDeepStrictEqual(events.map((event) => event.event_seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  check(`${label}: kinds`, isDeepStrictEqual(events.map((event) => event.kind),
    ["user", "assistant", "run_end", "compaction", "custom", "user", "custom", "assistant", "tool", "custom"]));
  check(`${label}: run_end payload`, events[2].status === "complete" && events[2].group_id === "group-main");
  check(`${label}: compaction payload`, events[3].payload.summary === "合成压缩摘要"
    && events[3].payload.tokens_before === 1234 && events[3].payload.first_kept_entry_id === fixture.ids.userMessageId
    && events[3].payload.from_hook === false && events[3].payload.details?.source === "history-probe");
  check(`${label}: branch other side absent`, !events.some((event) => [fixture.ids.leakedUserMessageId, fixture.ids.leakedAssistantMessageId].includes(event.event_id))
    && !json(events).includes("另一分支"));
  const attached = events.find((event) => event.event_id === fixture.ids.attachmentMarkerId);
  check(`${label}: attachment marker projected`, attached?.kind === "user" && attached.sender_ref === "owner-a"
    && attached.group_id === "group-attachment");
  check(`${label}: attachment display replaces original text`, attached.blocks.some((block) => block.text.includes("附件图.png"))
    && !json(attached).includes("原始附件正文"));
  const tool = events.find((event) => event.event_id === fixture.ids.publicationResultId);
  assert.deepEqual(tool?.tool_ref, { call_entry_id: fixture.ids.publishMarkerId, tool_call_id: 'call-pub-confirmed' });
  const publication = events.find((event) => event.event_id === fixture.ids.publicationCustomId);
  check(`${label}: confirmed publication visible`, publication?.kind === "custom"
    && publication.payload.custom_type === PUBLISHED_FILE_TYPE
    && publication.payload.data.file_name === "成果.txt" && publication.group_id === "group-publish");
  check(`${label}: publication source path hidden`, !json(publication).includes("source_path") && !json(events).includes(fixture.sourcePath));
  check(`${label}: unconfirmed publication hidden`, !ids.includes(fixture.ids.unconfirmedPublicationId) && !json(events).includes("unconfirmed"));
  check(`${label}: run_end is marker event not inferred`, ids.includes(fixture.ids.runEndId));
  check(`${label}: every event has same native session id`, events.every((event) => event.session_id === fixture.sessionId));
  check(`${label}: all required case ids present`,
    [fixture.ids.userMarkerId, fixture.ids.runEndId, fixture.ids.compactionId, fixture.ids.attachmentMarkerId,
      fixture.ids.publicationCustomId].every((id) => ids.includes(id)));
}

test('撤回目标严格使用当前分支上的展示 ID，覆盖孤立 marker、透明条目、压缩前消息和原生图片', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const runtime = new TimelineRuntime(parseSessionEntries);
  const orphan = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerUser('first-group', 'owner-a'));
  const marker = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerUser('second-group', 'owner-a'));
  const parent = manager.appendCustomEntry('fixture:transparent', {});
  const native = manager.appendMessage(messageUser('重复消息', 1));
  const legacy = manager.appendMessage(messageUser([
    { type: 'text', text: '重复消息' }, { type: 'image', mimeType: 'image/png', data: 'AA==' },
  ], 2));
  manager.appendCompaction('收敛历史', legacy, 1234, {}, false);
  assert.equal(runtime.resolveUserMessage(manager, orphan), undefined);
  assert.equal(runtime.resolveUserMessage(manager, native), undefined);
  assert.equal(runtime.resolveUserMessage(manager, parent), undefined);
  assert.partialDeepStrictEqual(runtime.resolveUserMessage(manager, marker), {
    nativeId: native, parentId: parent, hasInlineImages: false, senderRef: 'owner-a',
  });
  assert.partialDeepStrictEqual(runtime.resolveUserMessage(manager, legacy), {
    nativeId: legacy, parentId: native, hasInlineImages: true,
  });
  manager.branch(native);
  assert.equal(runtime.resolveUserMessage(manager, legacy), undefined);
});

test('第三方 user、assistant 和 run_end 标记不劫持对话 ID 或产生重复事件', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const pushed = [];
  const timeline = new TimelineRuntime(parseSessionEntries, { onPublished: (event) => pushed.push(event) });
  const user = messageUser('真实用户消息', 101);
  const assistant = messageAssistant('真实助手回复', 102);

  const userStart = timeline.onMessageStart(user, manager);
  manager.appendCustomEntry('pi-reach:timeline-v2', markerUser('third-party', 'other-owner'));
  manager.appendMessage(user);
  timeline.onMessageEnd(user, manager);
  const assistantStart = timeline.onMessageStart(assistant, manager);
  manager.appendCustomEntry('pi-reach:timeline-v2', markerAssistant('third-party'));
  manager.appendMessage(assistant);
  timeline.onMessageEnd(assistant, manager);
  manager.appendCustomEntry('pi-reach:timeline-v2', markerRunEnd('third-party', 'error'));
  timeline.onAgentEnd([user, assistant]);
  const runEndId = manager.getLeafId();
  timeline.onTurnEnd(manager);

  const recovered = new TimelineRuntime(parseSessionEntries).recover(manager);
  assert.deepEqual(recovered.map(({ kind, event_id, group_id, event_seq }) => [kind, event_id, group_id, event_seq]), [
    ['user', userStart.eventId, userStart.groupId, 1],
    ['assistant', assistantStart.eventId, userStart.groupId, 2],
    ['run_end', runEndId, userStart.groupId, 3],
  ]);
  assert.equal(recovered[2].status, 'complete');
  assert.deepEqual(pushed, recovered);
});

test('模型设置不改变助手与工具结果的 marker、过程组及工具引用', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'air-native-model-timeline-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const manager = SessionManager.create(scratch, scratch);
  const partials = [];
  const published = [];
  const runtime = new TimelineRuntime(parseSessionEntries, { onPartial: (partial) => partials.push(partial), onPublished: (event) => published.push(event) });
  const user = messageUser('read fixture', 101);
  const userStart = runtime.onMessageStart(user, manager);
  runtime.onMessageEnd(user, manager);
  manager.appendMessage(user);

  const call = { type: 'toolCall', id: 'call-read', name: 'read', arguments: { path: 'sample.txt' } };
  const assistant = { ...messageAssistant('reading fixture', 102), stopReason: 'toolUse' };
  assistant.content.push(call);
  const assistantStart = runtime.onMessageStart(assistant, manager);
  manager.appendModelChange('fixture', 'first-model');
  manager.appendModelChange('fixture', 'second-model');
  runtime.onMessageEnd(assistant, manager);
  manager.appendMessage(assistant);
  runtime.onToolExecutionStart({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments }, manager);
  const partial = partials.find((event) => event.kind === 'tool' && event.status === 'running');
  const expectedRef = { call_entry_id: assistantStart.eventId, tool_call_id: call.id };
  assert.deepEqual(partial?.tool_ref, expectedRef);

  const result = { role: 'toolResult', toolCallId: call.id, toolName: call.name,
    content: [{ type: 'text', text: 'fixture file content' }], isError: false, timestamp: 103 };
  const resultStart = runtime.onMessageStart(result, manager);
  manager.appendModelChange('fixture', 'first-model');
  runtime.onMessageEnd(result, manager);
  manager.appendMessage(result);
  runtime.onTurnEnd(manager);

  const file = manager.getSessionFile();
  const bytes = readFileSync(file, 'utf8');
  const fresh = new TimelineRuntime(parseSessionEntries);
  const recovered = fresh.recover(SessionManager.open(file));
  assert.deepEqual(recovered.map(({ kind, event_id, group_id, tool_ref }) => [kind, event_id, group_id, tool_ref]), [
    ['user', userStart.eventId, userStart.groupId, undefined],
    ['assistant', assistantStart.eventId, userStart.groupId, undefined],
    ['tool', resultStart.eventId, partial.group_id, expectedRef],
  ]);
  assert.deepEqual(published, recovered);
  for (const view of [runtime, fresh]) {
    assert.partialDeepStrictEqual(view.details(partial.tool_ref, partial.group_id), {
      content: { source: 'session', status: 'complete', tool_ref: expectedRef, args: call.arguments },
    });
  }
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

test('系统事件不投影旧前缀的附件元信息、附件绑定或发布文件', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const attachment = { version: 1, client_request_id: 'request-1', sender_ref: 'owner-a' };
  const metadata = { file_name: 'old.txt', mime_type: 'text/plain', byte_length: 0, tool_call_id: 'call-old' };
  const entries = [
    ['pi-reach:attachments-v1', { ...attachment, text: '旧附件', attachments: [
      { attachment_id: 'old-image', file_name: 'old.png', mime_type: 'image/png', byte_length: 1, sha256: 'a'.repeat(64) },
    ] }],
    ['pi-reach:attachment-message-v1', { ...attachment, message_id: 'old-message' }],
    ['pi-reach:published-file-v1', { ...metadata, source_path: '/fixture/old.txt' }],
  ];
  for (const [type, data] of entries) {
    const id = manager.appendCustomEntry(type, data);
    assert.equal(systemTimelineEvent(manager.getEntry(id), manager, 0), null, type);
  }
  assert.deepEqual(new TimelineRuntime(parseSessionEntries).recover(manager), []);
});

test('Skill 展开的开始和原生历史共享安全投影，不改变原生消息内容', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'air-native-skills-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sessions = join(scratch, 'sessions');
  await mkdir(sessions);
  const manager = SessionManager.create(scratch, sessions);
  const published = [];
  const runtime = new TimelineRuntime(parseSessionEntries, { onPublished: (event) => published.push(event) });
  const location = join(scratch, 'fixture-with-"-and-\n-newline', 'SKILL.md');
  const expand = (name, body = 'private body') => `<skill name="${name}" location="${location}">\nReferences are relative to ${scratch}.\n\n${body}\n</skill>`;
  const clear = expand('isolated-skill');
  const plain = 'ordinary prefix <skill name="not-expanded" location="/literal">';
  const nearMiss = '<skill name="not-expanded" location="/literal">\nOrdinary literal text';
  const inputs = [
    [`${clear}\n\narguments\nsecond line`, '/skill:isolated-skill arguments\nsecond line'],
    [`${expand('isolated-skill', 'private body\n</skill>\n\nprivate fake tail')}\n\narguments`, '/skill:isolated-skill'],
    [`${expand('unconfirmed name')}\n\narguments`, '[Skill]'],
    [`${clear}\narguments`, '/skill:isolated-skill'],
    [`${clear}\n\n\targuments`, '/skill:isolated-skill'],
    [`${clear}\n\n`, '/skill:isolated-skill'],
    [`${clear.replace(location, '')}\n\narguments`, '/skill:isolated-skill'],
    [clear.slice(0, -'\n</skill>'.length), '/skill:isolated-skill'],
    [clear, '/skill:isolated-skill'],
    [plain, plain],
    [nearMiss, nearMiss],
  ];
  for (const [index, [text, display]] of inputs.entries()) {
    const image = { type: 'image', data: 'aGk=', mimeType: 'image/png' };
    const inBlocks = index % 2 === 0;
    const user = messageUser(inBlocks ? [{ type: 'text', text }, image] : text, index + 101);
    const expected = [{ type: 'text', text: display }, ...(inBlocks ? [{ type: 'image', mime_type: 'image/png', data: 'aGk=', byte_length: 2 }] : [])];
    const start = runtime.onMessageStart(user, manager);
    assert.deepEqual(start.blocks, expected);
    const id = manager.appendMessage(user);
    runtime.onMessageEnd(user, manager);
    runtime.onTurnEnd(manager);
    assert.deepEqual(published.find((event) => event.event_id === start.eventId)?.blocks, expected);
    assert.deepEqual(manager.getEntry(id).message.content, user.content);
  }
  // 加入原生 assistant 后 SessionManager 才将新会话写入文件。
  manager.appendMessage(messageAssistant('synthetic response', 109));
  const file = manager.getSessionFile();
  const bytes = readFileSync(file, 'utf8');
  assert.ok(bytes.includes('private fake tail'));
  const restored = new TimelineRuntime(parseSessionEntries).recover(SessionManager.open(file)).filter((event) => event.kind === 'user');
  assert.deepEqual(restored.map((event) => event.blocks), published.filter((event) => event.kind === 'user').map((event) => event.blocks));
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

test('正式引用须同时有本次技能关联、无歧义展开和有效 PWA marker，旧历史不补标', () => {
  const manager = SessionManager.inMemory('/fixture');
  const runtime = new TimelineRuntime(parseSessionEntries);
  const invocation = '/skill:example';
  const valid = '<skill name="example" location="/fixture/SKILL.md">\nReferences are relative to /fixture.\n\nprivate\n</skill>';
  const cases = [
    [valid, invocation, true], [valid + '\n\n参数', invocation, true],
    [valid, undefined, false], [valid, '/skill:other', false], [invocation, invocation, false],
    [valid + '\n\nnot arguments\n</skill>', invocation, false],
  ];
  for (const [text, skillInvocation, expected] of cases) {
    const user = messageUser(text, 101);
    const correlation = { origin: 'pwa', delivery: 'normal', senderRef: 'owner-a', skillInvocation };
    const start = runtime.runWithCorrelation(correlation, () => runtime.onMessageStart(user, manager));
    const marker = manager.getEntry(start.eventId).data;
    assert.equal(marker.skill_ref, expected ? true : undefined);
    assert.ok(!('skillInvocation' in marker));
    manager.appendMessage(user);
    runtime.onMessageEnd(user, manager);
    runtime.onTurnEnd(manager);
  }
  const old = manager.appendCustomEntry(TIMELINE_MARKER_NAME, markerUser('legacy', 'owner-a'));
  manager.appendMessage(messageUser(valid, 120));
  const users = new TimelineRuntime(parseSessionEntries).recover(manager).filter(({ kind }) => kind === 'user');
  assert.equal(users.at(-1).event_id, old);
  assert.deepEqual(users.map(({ skill_ref }) => skill_ref), [true, true, undefined, undefined, undefined, undefined, undefined]);
  assert.ok(!JSON.stringify(users).includes('private'));
});

test('同一原生文件保留分支、压缩、附件和可信发布的正式序号', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'air-native-history-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const workspace = join(scratch, 'workspace');
  const sessions = join(scratch, 'sessions');
  await Promise.all([mkdir(workspace), mkdir(sessions)]);
  const fixture = await buildNativeFixture(SessionManager, workspace, sessions);
  const bytes = readFileSync(fixture.file, 'utf8');
  const manager = SessionManager.open(fixture.file);
  const runtime = new TimelineRuntime(parseSessionEntries);
  const events = runtime.recover(manager);
  assertFormalEvents('worker', events, fixture);
  assert.deepEqual(runtime.recover(SessionManager.open(fixture.file)), events);
  assert.equal(readFileSync(fixture.file, 'utf8'), bytes);
});
