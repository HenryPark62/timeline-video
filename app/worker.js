// Parses timeline files off the main thread so large exports don't freeze the page.

import { readJson, parseTimeline, mergeData } from './parser.js';

/** Some Windows programs save text as UTF-16. */
async function readText(file) {
  const [a, b] = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(await file.arrayBuffer());
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(await file.arrayBuffer());
  return file.text();
}

async function readTimeline(file) {
  let text;
  try {
    text = await readText(file);
  } catch {
    throw new Error(`${file.name}: 파일을 읽지 못했어요. 약 500MB가 넘는 파일은 열 수 없어요.`);
  }
  let result;
  try {
    result = readJson(text);
  } catch {
    throw new Error(`${file.name}: JSON 형식이 아니거나 파일이 손상됐어요.`);
  }
  try {
    return { data: parseTimeline(result.json), cutOff: result.cutOff };
  } catch (err) {
    throw new Error(
      result.cutOff
        ? `${file.name}: 파일이 잘려 있고, 남은 부분에서 위치 기록을 찾지 못했어요. 휴대폰에서 내보낸 파일 자체를 옮겨 주세요.`
        : `${file.name}: ${err.message}`,
    );
  }
}

self.onmessage = async ({ data: files }) => {
  try {
    const parsed = [];
    let cutOff = false;
    for (const file of files) {
      self.postMessage({ type: 'progress', name: file.name });
      const result = await readTimeline(file);
      parsed.push(result.data);
      cutOff ||= result.cutOff;
    }
    self.postMessage({ type: 'done', data: mergeData(parsed), cutOff });
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message });
  }
};
