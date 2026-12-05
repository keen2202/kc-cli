import React from 'react';
import { Box, Text } from 'ink';
import { useTheme } from '../hooks/useTheme.js';
import { useFocusLayer } from '../hooks/useFocusLayer.js';
import type { KeypressEvent } from '../keypress.js';

interface ExitConfirmDialogProps {
  onConfirm: () => void;
  onCancel: () => void;
}

export function ExitConfirmDialog({ onConfirm, onCancel }: ExitConfirmDialogProps) {
  const { colors } = useTheme();
  // Modal focus layer: Y confirms, N cancels, everything else is swallowed;
  // ESC cancels via the stack's unified escape semantics.
  useFocusLayer({
    id: 'exit-confirm',
    onKey: (event: KeypressEvent) => {
      if (event.name === 'y' || event.name === 'Y') onConfirm();
      else if (event.name === 'n' || event.name === 'N') onCancel();
      return true;
    },
    onEscape: () => {
      onCancel();
      return true;
    },
  });

  return (
    <Box
      position="absolute"
      top="50%"
      left="50%"
      flexDirection="column"
      borderStyle="single"
      borderColor={colors.border}
      padding={1}
      backgroundColor={colors.background}
    >
      <Box marginBottom={1}>
        <Text bold>Exit kc-cli?</Text>
      </Box>
      <Box marginBottom={1}>
        <Text>Any active session will be terminated.</Text>
      </Box>
      <Box flexDirection="row">
        <Text>[Y] Yes, exit  </Text>
        <Text dimColor>[N/Esc] Cancel</Text>
      </Box>
    </Box>
  );
}
