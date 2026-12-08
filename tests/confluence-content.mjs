import assert from 'node:assert/strict';
import test from 'node:test';
import { pageDiff, replaceSection } from '../dist/confluence-content.js';

test('a section splice keeps original bytes in surrounding storage, including macros and Unicode', () => {
  const prefix = "\r\n<ac:structured-macro ac:name='code'><ac:plain-text-body><![CDATA[<h2>A & B</h2>🪐]]></ac:plain-text-body></ac:structured-macro><!-- <h2>A & B</h2> -->\r\n<h2 id='one' data-label='x > y'> A&nbsp;<em>&amp;</em> B </h2>";
  const body = '\n<p>old text</p><h3>Subsection</h3><p>old details</p>';
  const suffix = '<h2 data-x="&gt;">Next</h2>\r\n<p>preserve &ndash; this</p>';
  const replacement = '<p>new &copy; 2026</p>';
  assert.equal(replaceSection(prefix + body + suffix, 'Home', 'A & B', replacement), prefix + replacement + suffix);
});

test('structural wrappers start a section boundary, and replacing a heading inside stops at its enclosing element', () => {
  const start = '<h2>A</h2><p>old</p>';
  for (const [open, close] of [
    ["<ac:structured-macro ac:name='expand'><ac:rich-text-body>", '</ac:rich-text-body></ac:structured-macro>'],
    ['<ac:layout><ac:layout-cell>', '</ac:layout-cell></ac:layout>'],
  ]) {
    const wrapper = open + '<h2>B</h2><p>b</p>' + close;
    const end = '<h2>C</h2><p>c</p>';
    assert.equal(replaceSection(start + wrapper + end, 'Home', 'A', '<p>new</p>'), '<h2>A</h2><p>new</p>' + wrapper + end);
    assert.equal(replaceSection(start + wrapper + end, 'Home', 'B', ''), start + open + '<h2>B</h2>' + close + end);
  }
  const panel = "<ac:structured-macro ac:name='info'><ac:rich-text-body><h2>X</h2></ac:rich-text-body></ac:structured-macro>";
  assert.equal(replaceSection(start + panel + '<h1>Next</h1>', 'Page', 'A', 'new'), '<h2>A</h2>new<h1>Next</h1>');
});

test('an ambiguous or page-title-only edit is refused, and malformed storage cannot be submitted', () => {
  assert.throws(() => replaceSection('<h2>A</h2><h3>A</h3>', '', 'A', ''), /ambiguous/);
  assert.throws(() => replaceSection('<h1>Home</h1><p>all</p>', 'Home', 'Home', ''), /title/);
  assert.throws(() => replaceSection('<h2>a</h2>', 'Home', 'A', ''), /not found/);
  assert.throws(() => replaceSection('<h2>A<code>BC</code></h2>', 'Home', 'A', ''), /not found/);
  assert.throws(() => replaceSection('<h2>A</h2><p>', 'Home', 'A', ''), /malformed/);
  assert.throws(() => replaceSection('<h2>A</h2>', 'Home', 'A', '</p>'), /malformed/);
});

test('page differences are unified, have three context lines and ignore line-ending conventions', () => {
  assert.equal(pageDiff('one\r\ntwo', 'one\ntwo\n', 2, 3), '');
  const patch = pageDiff('x\na\nb\nc\nold\nd\ne\nf\ny', 'x\na\nb\nc\nnew\nd\ne\nf\ny', 2, 3);
  assert.equal(patch, '--- v2\n+++ v3\n@@ -2,7 +2,7 @@\n a\n b\n c\n-old\n+new\n d\n e\n f');
});
