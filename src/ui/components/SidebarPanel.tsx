// Real ink sidebar panel — consumes live SidebarData collected by
// useStreamingEvents. Replaces the static SidebarPlaceholder in AppRoot.
//
// Height truth has a single owner (spec §3.2.2): the panel measures its own
// allotted rows via measureElement and truncates its item lists to fit. No
// parent injects a computed height; the Layout slot merely clips overflow as
// a defensive backstop.

import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { computeOpenCodeLayout, getFrameHeight } from '../layout.js';
import { useTheme } from '../hooks/useTheme.js';
import type { ThemeColors } from '../theme.js';
import type {
  SidebarData,
  SidebarTool,
  SidebarTask,
  SidebarFile,
} from '../view-protocol.js';

interface SidebarPanelProps {
  data: SidebarData;
}

function toolStatusColor(status: SidebarTool['status'], colors: ThemeColors): string {
  switch (status) {
    case 'running': return colors.primary;
    case 'completed': return colors.success;
    case 'failed': return colors.error;
    default: return colors.muted;
  }
}

function toolStatusIcon(status: SidebarTool['status']): string {
  switch (status) {
    case 'running': return '⟳';
    case 'completed': return '✓';
    case 'failed': return '✗';
    default: return '·';
  }
}

function taskStatusIcon(status: SidebarTask['status']): string {
  switch (status) {
    case 'in_progress': return '⟳';
    case 'completed': return '✓';
    case 'blocked': return '⏸';
    default: return '·';
  }
}

function taskStatusColor(status: SidebarTask['status'], colors: ThemeColors): string {
  switch (status) {
    case 'in_progress': return colors.primary;
    case 'completed': return colors.success;
    case 'blocked': return colors.warning;
    default: return colors.muted;
  }
}

function fileIcon(file: SidebarFile, colors: ThemeColors): { icon: string; color: string } {
  if (file.hasError) return { icon: '✗', color: colors.error };
  if (file.hasWarning) return { icon: '⚠', color: colors.warning };
  return { icon: '·', color: colors.muted };
}

interface SectionProps {
  title: string;
  count: number;
  emptyLabel: string;
  children?: React.ReactNode;
}

function Section({ title, count, emptyLabel, children }: SectionProps) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold>
        {title}
        {count > 0 ? <Text dimColor> ({count})</Text> : null}
      </Text>
      {count === 0 ? <Text dimColor>  {emptyLabel}</Text> : children}
    </Box>
  );
}

export const SidebarPanel = React.memo(function SidebarPanel({ data }: SidebarPanelProps) {
  const { colors } = useTheme();
  const { height: termHeight, width: termWidth } = useTerminalSize();

  // Self-measure the rows/columns Yoga actually allotted to this panel. Until
  // the first measurement lands (or if it fails), fall back to a conservative
  // bound derived from the terminal size; the slot's overflow clip catches
  // any first-frame excess.
  const rootRef = useRef<DOMElement | null>(null);
  const [measured, setMeasured] = useState<{ rows: number; cols: number } | null>(null);
  useEffect(() => {
    if (!rootRef.current) return;
    const { height: rows, width: cols } = measureElement(rootRef.current);
    if (rows > 0 && (measured?.rows !== rows || measured?.cols !== cols)) {
      setMeasured({ rows, cols });
    }
  });
  // Policy-derived fallback for the first frame (mirrors the Layout slot:
  // frame minus header/status strips and the session-info block).
  const frameHeight = getFrameHeight(termHeight);
  const policy = computeOpenCodeLayout(termWidth, frameHeight);
  const rows = measured?.rows
    ?? Math.max(2, frameHeight - policy.headerHeight - policy.statusBarHeight - 10);
  const cols = measured?.cols ?? Math.max(20, policy.rightPanelWidth - 2);

  // Budget how many items each section may show so the panel never overflows
  // its allotment. Four section headers + borders consume ~9 rows; the
  // remainder is split only across the populated sections (empty sections
  // consume no item budget), so active sections each get more rows.
  const budget = Math.max(2, rows - 9);
  const activeSections =
    (data.tools.length > 0 ? 1 : 0) +
    (data.files.length > 0 ? 1 : 0) +
    (data.tasks.length > 0 ? 1 : 0) +
    (data.memories.length > 0 ? 1 : 0);
  const perSection = Math.max(1, Math.floor(budget / Math.max(1, activeSections)));

  const tools = data.tools.slice(-perSection);
  const files = data.files.slice(-perSection);
  const tasks = data.tasks.slice(-perSection);
  const memories = data.memories.slice(-perSection);

  const maxName = Math.max(6, cols - 8);
  const clip = (s: string) => (s.length > maxName ? s.slice(0, maxName - 1) + '…' : s);
  // Tool names get a tighter budget so the detail summary stays visible; the
  // row-level wrap="truncate" handles final clipping at the real column width.
  const maxToolName = Math.max(6, Math.min(12, maxName));
  const clipTool = (s: string) => (s.length > maxToolName ? s.slice(0, maxToolName - 1) + '…' : s);

  return (
    <Box ref={rootRef} height="100%" flexDirection="column" borderStyle="single" paddingLeft={1} paddingRight={1} overflow="hidden">
      <Section title="Tools" count={data.tools.length} emptyLabel="No tool calls yet">
        {tools.map((tool, i) => (
          // wrap="truncate" keeps each tool entry on a single row even when the
          // detail summary would otherwise wrap and blow the section budget.
          <Text key={`tool-${i}`} wrap="truncate">
            <Text color={toolStatusColor(tool.status, colors)}>{toolStatusIcon(tool.status)} </Text>
            <Text>{clipTool(tool.name)}</Text>
            {tool.detail ? <Text dimColor> {tool.detail}</Text> : null}
            {tool.duration ? <Text dimColor> ({tool.duration})</Text> : null}
          </Text>
        ))}
      </Section>

      <Section title="Files" count={data.files.length} emptyLabel="No files tracked">
        {files.map((file, i) => {
          const { icon, color } = fileIcon(file, colors);
          return (
            <Text key={`file-${i}`}>
              <Text color={color}>{icon} </Text>
              <Text dimColor>{clip(file.path)}</Text>
            </Text>
          );
        })}
      </Section>

      <Section title="Tasks" count={data.tasks.length} emptyLabel="No tasks yet">
        {tasks.map((task, i) => (
          <Text key={`task-${i}`}>
            <Text color={taskStatusColor(task.status, colors)}>{taskStatusIcon(task.status)} </Text>
            <Text dimColor>{clip(task.title)}</Text>
          </Text>
        ))}
      </Section>

      <Section title="Memory" count={data.memories.length} emptyLabel="No memories yet">
        {memories.map((mem, i) => (
          <Text key={`mem-${i}`}>
            <Text color={colors.primary}>· </Text>
            <Text dimColor>{clip(mem.name)}</Text>
          </Text>
        ))}
      </Section>
    </Box>
  );
});
