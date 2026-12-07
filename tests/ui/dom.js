// A browser for the screen tests, without vitest's jsdom environment: the files then go through the
// same module pipeline as every other test, which is what lets V8 coverage see the React files.
// Import it before @testing-library/react.
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const { window } = dom;

for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis && key !== "navigator") continue;
  Object.defineProperty(globalThis, key, { configurable: true, get: () => window[key], set: (v) => { Object.defineProperty(globalThis, key, { value: v, writable: true, configurable: true }); } });
}
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
globalThis.window = window;
globalThis.document = window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
