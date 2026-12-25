import { test, expect } from '@playwright/test';
import { loadAppCssParts } from '../lib/engine.js';

// The app injects this CSS with a script built from YouTubeMusicWebView.swift. If that script fails to
// parse (a backtick in a CSS comment once ended the old template literal), NONE of the CSS applies in
// the app, and the page specs (layout.spec.js) inject a working copy. Parse the exact shipped script.
test('the shipped app-CSS injection script parses', () => {
  const { script, interpolations } = loadAppCssParts();
  expect(interpolations, 'cssJs embeds the CSS as a JSON literal').toEqual(['cssLiteral']);
  expect(() => new Function(script), 'cssJs is valid JavaScript').not.toThrow();
});
