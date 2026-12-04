export interface TextEdit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/** Compute the entire edit batch before offering a preview or writing a file. */
export function applyTextEdits(
  original: string,
  edits: readonly TextEdit[],
): { content: string; changes: string[] } | { error: string } {
  let content = original;
  const changes: string[] = [];
  for (const edit of edits) {
    const label = `"${edit.old_string.slice(0, 50)}..."`;
    if (edit.replace_all) {
      const parts = content.split(edit.old_string);
      // The existing empty search counts both boundaries as well as the gaps.
      const count = edit.old_string === '' ? content.length + 1 : parts.length - 1;
      content = parts.join(edit.new_string);
      changes.push(`Replaced ${count} occurrences of ${label}`);
    } else if (content.includes(edit.old_string)) {
      content = content.replace(edit.old_string, edit.new_string);
      changes.push(`Replaced ${label}`);
    } else {
      return { error: `String not found: ${label}` };
    }
  }
  return { content, changes };
}
