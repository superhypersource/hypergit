import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_SUMMARY_BYTES = 32 * 1024;
const DEFAULT_MAX_ERROR_BYTES = 2 * 1024;

export function escapeWorkflowProperty(value) {
  return String(value ?? '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C');
}

export function escapeWorkflowData(value) {
  return String(value ?? '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

export function stripAnsi(text) {
  return String(text ?? '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

export function truncateUtf8(text, maxBytes) {
  const input = String(text ?? '');
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  const suffix = '\n... [truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = Math.min(input.length, budget);
  while (end > 0 && Buffer.byteLength(input.slice(0, end), 'utf8') > budget) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(input.slice(0, end), 'utf8') - budget) / 2));
  }
  return input.slice(0, end) + suffix;
}

export function toRelativePath(filePath, cwd = process.cwd()) {
  if (!filePath) return '';
  const rel = path.isAbsolute(filePath) ? path.relative(cwd, filePath) : filePath;
  return rel.split(path.sep).join('/');
}

export function extractErrorDetails(error) {
  if (!error) {
    return { message: 'Test failed', stack: '' };
  }
  const root = error.cause && typeof error.cause === 'object' ? error.cause : error;
  const rawMessage = root.message || error.message || String(root);
  const message = stripAnsi(rawMessage).trim() || 'Test failed';
  const rawStack = root.stack || error.stack || '';
  const stack = stripAnsi(rawStack).trim();
  return { message, stack };
}

export function formatAnnotation(failure) {
  const props = [];
  if (failure.file) {
    props.push(`file=${escapeWorkflowProperty(failure.file)}`);
    if (Number.isInteger(failure.line) && failure.line > 0) {
      props.push(`line=${failure.line}`);
    }
    if (Number.isInteger(failure.column) && failure.column > 0) {
      props.push(`col=${failure.column}`);
    }
  }
  if (failure.name) {
    props.push(`title=${escapeWorkflowProperty(failure.name)}`);
  }
  const propSegment = props.length > 0 ? ` ${props.join(',')}` : '';
  const singleLineMessage = failure.message.split(/\r?\n/)[0] || 'Test failed';
  return `::error${propSegment}::${escapeWorkflowData(singleLineMessage)}\n`;
}

export function formatStepSummary({
  passed,
  failed,
  skipped,
  todo,
  failures,
  maxBytes = DEFAULT_MAX_SUMMARY_BYTES,
}) {
  const lines = [
    '### Node Test Results',
    '',
    `Passed: **${passed}** | Failed: **${failed}** | Skipped: **${skipped}** | Todo: **${todo}**`,
    '',
  ];

  if (failures.length > 0) {
    lines.push('#### Failing Tests', '');
    for (const failure of failures) {
      const location = failure.file
        ? failure.line
          ? ` (\`${failure.file}:${failure.line}\`)`
          : ` (\`${failure.file}\`)`
        : '';
      lines.push(`- **${failure.name}**${location}`);
      const detail = truncateUtf8(failure.stack || failure.message, DEFAULT_MAX_ERROR_BYTES);
      lines.push('', '~~~~text', detail, '~~~~', '');
    }
  }

  return truncateUtf8(lines.join('\n'), maxBytes) + '\n';
}

export function createReporter(options = {}) {
  return async function* ciTestReporter(source) {
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    const isGitHubActions = env.GITHUB_ACTIONS === 'true';
    const summaryPath = env.GITHUB_STEP_SUMMARY || '';

    if (!isGitHubActions && !summaryPath) {
      for await (const _event of source) {
        // Silent locally so spec reporter output stays clean and readable.
      }
      return;
    }

    let passed = 0;
    let skipped = 0;
    let todo = 0;
    const rawFailures = [];

    for await (const event of source) {
      if (event.type === 'test:pass') {
        if (event.data?.skip) {
          skipped += 1;
        } else if (event.data?.todo) {
          todo += 1;
        } else {
          passed += 1;
        }
      } else if (event.type === 'test:fail') {
        const error = event.data?.details?.error;
        const failureType = error?.failureType;
        const { message, stack } = extractErrorDetails(error);
        rawFailures.push({
          name: event.data?.name || 'Unnamed test',
          file: toRelativePath(event.data?.file, cwd),
          line: event.data?.line,
          column: event.data?.column,
          failureType,
          message,
          stack,
        });
      }
    }

    const leafFailures = rawFailures.filter((f) => f.failureType !== 'subtestsFailed');
    const failures = leafFailures.length > 0 ? leafFailures : rawFailures;

    if (isGitHubActions) {
      for (const failure of failures) {
        yield formatAnnotation(failure);
      }
    }

    if (summaryPath) {
      const markdown = formatStepSummary({
        passed,
        failed: failures.length,
        skipped,
        todo,
        failures,
      });
      fs.appendFileSync(summaryPath, markdown, 'utf8');
    }
  };
}

export default createReporter();
