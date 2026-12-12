import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeSecretRisk, redactSensitiveText, runBoundedAgentReview } from './engine.js';
import { DEMO_REPOS } from './demoRepo.js';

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
        severity: f.severity
      }));

      assert.deepEqual(actual, vector.expected);

      for (const finding of report.findings) {
        assert.ok(
          finding.redactedPreview.includes('****'),
          `Expected redacted preview for ${vector.id}`
        );
      }

      const hasBlocking = vector.expected.some(
        (e) => e.severity === 'CRITICAL' || e.severity === 'HIGH'
      );
      assert.equal(report.passed, !hasBlocking);
    });
  }

  it('redactSensitiveText removes CRITICAL and HIGH secrets prior to agent dispatch', () => {
    const ghToken = ['ghp_', 'AbCdEfGhIjKlMnOpQrStUvWxYz'].join('');
    const googleKey = ['AIza', 'SyA1234567890abcdefghijklmno'].join('');
    const raw = `Check auth with ${ghToken} and key=${googleKey}`;
    const result = redactSensitiveText(raw);

    assert.equal(result.blocked, true);
    assert.ok(result.redactedCount >= 2);
    assert.ok(!result.sanitizedText.includes(ghToken));
    assert.ok(!result.sanitizedText.includes(googleKey));
    assert.equal(analyzeSecretRisk([], { rawSnippet: result.sanitizedText }).passed, true);
  });

  it('runBoundedAgentReview caps at 3 turns, redacts secrets, and aborts early on no new findings', () => {
    const rawSecret = ['AKIA', 'IOSFODNN7REALKEY'].join('');
    const res = runBoundedAgentReview(DEMO_REPOS[0], {
      directive: `Verify ${rawSecret} handling in mcp/server.ts`,
      file: 'mcp/server.ts',
      maxIterations: 10
    });

    assert.equal(res.trace.maxIterations, 3);
    assert.ok(res.trace.iteration >= 1 && res.trace.iteration <= 3);
    assert.ok(res.redactedCount >= 1);
    assert.ok(!res.redactedDirective.includes(rawSecret));
    assert.ok(res.comments.every((c) => c.role === 'agent' && !c.body.includes(rawSecret)));
    assert.ok(res.trace.spans.some((s) => s.name === 'secret.redact'));

    // Clean snapshot with passing gates should abort early before turn 3
    const cleanRepo = {
      ...DEMO_REPOS[0],
      commits: [
        {
          ...DEMO_REPOS[0].commits[0],
          files: [
            {
              path: 'src/clean.ts',
              status: 'modified' as const,
              language: 'typescript',
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  header: '@@ -1,1 +1,2 @@',
                  oldStart: 1,
                  oldCount: 1,
                  newStart: 1,
                  newCount: 2,
                  lines: [{ type: 'add' as const, oldLine: null, newLine: 2, content: 'export const ok = true;' }]
                }
              ]
            }
          ]
        }
      ],
      checkResults: {
        'gate-ts': { status: 'pass' as const, detail: 'passed', durationMs: 120, verified: true },
        'gate-rust': { status: 'pass' as const, detail: 'passed', durationMs: 210, verified: true }
      }
    };
    const earlyRes = runBoundedAgentReview(cleanRepo, {
      directive: 'Quick sanity check',
      file: 'src/clean.ts'
    });
    assert.equal(earlyRes.trace.iteration, 1, 'should abort early on turn 2 when no new findings exist');
    assert.ok(earlyRes.trace.spans.some((s) => s.name === 'agent.turn.2' && s.status === 'skipped'));
  });
});
