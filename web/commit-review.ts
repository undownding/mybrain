// Only LF separates Git records. CR and Unicode line separators can occur
// inside a changed line, and the commit message can itself look like a header.
export function commitReview(detail: string) {
  const start = detail.search(/\n\ndiff --git [^\n]+\n(?:index |old mode |new file mode )/)
  if (start === -1) return null
  const tail = detail.search(/\n\n本步成功后依次核对并单独确认 · [^\n]+$/)
  const end = tail > start ? tail : detail.length
  const patch = detail.slice(start + 2, end)
  const files = patch.split(/(?<=\n)(?=diff --git )/).map((text) => {
    // No renames in a commit preview. Keep unusual or quoted labels verbatim.
    const label = text.slice('diff --git '.length, text.indexOf('\n'))
    const name = label.replace(/^a\/(.+) b\/\1$/s, '$1')
    const firstHunk = text.indexOf('\n@@ ')
    const body = firstHunk < 0 ? '' : text.slice(firstHunk)
    const added = body.match(/\n\+/g)?.length ?? 0
    const removed = body.match(/\n-/g)?.length ?? 0
    return { name, text, added, removed }
  })
  return {
    header: detail.slice(0, start),
    files,
    footer: detail.slice(end + 2),
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
  }
}
