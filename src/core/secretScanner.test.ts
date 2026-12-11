import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeSecretRisk } from './engine.js';

interface SharedVector {
  id: string;
  parts: string[];
  expected: Array<{ ruleId: string; severity: string }>;
}

const currentDir = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(currentDir, '../../../test-vectors/secret-scanner-vectors.json');

describe('TypeScript secret scanner shared vector parity', () => {
  const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as SharedVector[];

  it('loads a non-empty shared vector suite', () => {
    assert.ok(vectors.length >= 15);
  });

  for (const vector of vectors) {
    it(`matches vector: ${vector.id}`, () => {
      const input = vector.parts.join('');
      const report = analyzeSecretRisk([], { rawSnippet: input });
      const actual = report.findings.map((f) => ({
        ruleId: f.ruleId,
        severity: f.severity,
      }));

      assert.deepEqual(actual, vector.expected);

      for (const finding of report.findings) {
        assert.ok(
          finding.redactedPreview.includes('****'),
          `Expected redacted preview for ${vector.id}`,
        );
      }

      const hasBlocking = vector.expected.some(
        (e) => e.severity === 'CRITICAL' || e.severity === 'HIGH',
      );
      assert.equal(report.passed, !hasBlocking);
    });
  }
});
