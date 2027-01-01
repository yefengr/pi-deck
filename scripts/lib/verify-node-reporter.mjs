export default async function* verifyNodeReporter(events) {
  const files = [];
  let run = null;
  for await (const { type, data } of events) {
    if (type !== 'test:summary') continue;
    const summary = { success: data.success, counts: data.counts };
    // --test 的总计可能含空文件的占位通过；独立入口只有带 file 的 summary。
    if (data.file !== undefined) files.push(summary);
    else run = summary;
  }
  yield `${JSON.stringify({ format: 'pi-air-node-test-v1', files, run })}\n`;
}
