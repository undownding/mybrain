import { expect, test } from 'vitest'
import { splitDiff } from '../web/run-diff.ts'

test('groups Git patches by file, counting only lines inside hunks', () => {
  const patch = [
    'diff --git a/文件 名.ts b/文件 名.ts',
    'index aa..bb 100644',
    '--- a/文件 名.ts',
    '+++ b/文件 名.ts',
    '@@ -1,2 +1,3 @@',
    ' unchanged',
    '--- old',
    '+++ new',
    '+one more',
    '\\ No newline at end of file',
    'diff --git a/img.png b/img.png',
    'Binary files a/img.png and b/img.png differ',
    'diff --git a/app.md b/app.md',
    'deleted file mode 100644',
    '--- a/app.md',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-example',
    '…差异超过 512 KiB，请在工作树本地查看完整内容。',
  ].join('\n')
  const files = splitDiff(patch)
  expect(files.map(({ name, added, removed }) => [name, added, removed])).toEqual([
    ['文件 名.ts', 2, 1],
    ['img.png', 0, 0],
    ['app.md', 0, 1],
  ])
  expect(files.map((f) => f.blocks.map((b) => b.text).join('\n')).join('')).toEqual(patch)
})
test('handles absent and unstructured diffs without inventing file counts', () => {
  expect(splitDiff('')).toEqual([])
  expect(splitDiff('unstructured')[0]).toMatchObject({
    file: false,
    blocks: [{ kind: 'meta', text: 'unstructured' }],
  })
})
