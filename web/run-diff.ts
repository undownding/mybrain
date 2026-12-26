// The server returns a plain Git patch. Preserve the complete original lines,
// including file modes, binary notices and any truncated tail.
export function splitDiff(diff: string) {
  if (!diff) return []
  return diff.split(/^(?=diff --git )/m).map((text) => {
    const lines = text.split('\n')
    const file = lines[0].startsWith('diff --git ')
    const name = file
      ? lines[0].replace(/^diff --git a\/(.*) b\/\1$/, '$1').replace(/^diff --git /, '')
      : '变更内容'
    let added = 0,
      removed = 0,
      inHunk = false
    const blocks: { kind: string; text: string }[] = []
    for (const line of lines) {
      let kind = ''
      if (line.startsWith('@@')) {
        inHunk = true
        kind = 'hunk'
      } else if (inHunk && line.startsWith('+')) {
        added++
        kind = 'add'
      } else if (inHunk && line.startsWith('-')) {
        removed++
        kind = 'remove'
      } else if (!inHunk) kind = 'meta'
      const previous = blocks.at(-1)
      if (previous?.kind === kind) previous.text += '\n' + line
      else blocks.push({ kind, text: line })
    }
    return { name, file, added, removed, blocks }
  })
}
