import React from 'react';
import { Box, Text } from 'ink';
import { useTheme } from '../hooks/useTheme.js';

export function ErrorBar({ errors, compact }: { errors: string[]; compact?: boolean }) {
  const { colors } = useTheme();
  if (errors.length === 0) return null;

  // Show the most recent error. The bar owns its own height bound: one
  // truncated message row inside the border, so its natural height is fixed
  // and Yoga can measure it (no reserved slot in layout.ts). On short frames
  // (compactVertical) the border is dropped to a bare single-line strip.
  const latest = errors[errors.length - 1];

  if (compact) {
    return (
      <Box flexDirection="row" paddingLeft={1} paddingRight={1}>
        <Text wrap="truncate-end">
          <Text color={colors.error}>⚠ Error: </Text>
          {latest}
          <Text dimColor>  [Esc to dismiss]</Text>
        </Text>
      </Box>
    );
  }

  return (
    <Box
      flexDirection="row"
      borderStyle="single"
      borderColor={colors.error}
      paddingLeft={1}
      paddingRight={1}
      marginBottom={1}
    >
      {/* Single truncating Text keeps the bar exactly one row tall even for
          long coded messages (nested Texts render inline; the outer truncates). */}
      <Text wrap="truncate-end">
        <Text color={colors.error}>⚠ Error: </Text>
        {latest}
        <Text dimColor>  [Esc to dismiss]</Text>
      </Text>
    </Box>
  );
}
