// Parses timeline files off the main thread so large exports don't freeze the page.

import { parseTimeline, mergeData } from './parser.js';

async function readJson(file) {
  let text;
  try {
    text = await file.text();
  } catch {
    throw new Error(`${file.name}: 파일을 읽지 못했어요. 약 500MB가 넘는 파일은 열 수 없어요.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file.name}: JSON 형식이 아니거나 파일이 손상됐어요.`);
  }
}

self.onmessage = async ({ data: files }) => {
  try {
    const parsed = [];
    for (const file of files) {
      self.postMessage({ type: 'progress', name: file.name });
      const json = await readJson(file);
      try {
        parsed.push(parseTimeline(json));
      } catch (err) {
        throw new Error(`${file.name}: ${err.message}`);
      }
    }
    self.postMessage({ type: 'done', data: mergeData(parsed) });
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message });
  }
};
