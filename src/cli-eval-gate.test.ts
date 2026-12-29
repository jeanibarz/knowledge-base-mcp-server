import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { parseEvalGateArgs, runEvalGate, runSimulatedGateEval } from './cli-eval-gate.js';
import { aggregateGateEval, normalizeGateEvalFixture } from './relevance-gate-eval.js';

describe('parseEvalGateArgs', () => {
  it('parses the fixture path and every option', () => {
    expect(parseEvalGateArgs([
      'q.yml',
      '--calibration=cal.yml',
      '--endpoint=http://127.0.0.1:8080',
      '--model=local',
      '--dry-run',
      '--format=json',
      '--out=report.md',
    ])).toEqual({
      fixturePath: 'q.yml',
      calibrationPath: 'cal.yml',
      endpoint: 'http://127.0.0.1:8080',
      model: 'local',
      dryRun: true,
      m1: false,
      format: 'json',
      outPath: 'report.md',
    });
  });

  it('parses the M1 canary flags', () => {
    expect(parseEvalGateArgs([
      'q.yml',
      '--m1',
      '--floor-sweep=0.80:1.10:0.05',
      '--score-floor=0.9',
    ])).toEqual({
      fixturePath: 'q.yml',
      dryRun: false,
      m1: true,
      floorSweepSpec: '0.80:1.10:0.05',
      scoreFloor: 0.9,
      format: 'md',
    });
  });

  it('rejects malformed flags', () => {
    expect(() => parseEvalGateArgs(['q.yml', '--format=yaml'])).toThrow(/invalid --format/);
    expect(() => parseEvalGateArgs(['q.yml', '--bogus'])).toThrow(/unknown flag/);
    expect(() => parseEvalGateArgs(['q.yml', 'extra.yml'])).toThrow(/unexpected argument/);
    expect(() => parseEvalGateArgs(['q.yml', '--endpoint='])).toThrow(/requires a non-empty value/);
    expect(() => parseEvalGateArgs(['q.yml', '--floor-sweep=0.8:1.0'])).toThrow(/lo:hi:step/);
    expect(() => parseEvalGateArgs(['q.yml', '--score-floor=-1'])).toThrow(/positive number/);
  });
});

describe('runSimulatedGateEval against the committed RFC 018 fixture', () => {
  const raw = yaml.load(
    fs.readFileSync(path.join('docs', 'testing', 'fixtures', 'rfc-018-gate-eval', 'queries.yml'), 'utf-8'),
  );
  const fixture = normalizeGateEvalFixture(raw);
  const caseResults = runSimulatedGateEval(fixture);
  const aggregate = aggregateGateEval(caseResults, {
    epsilon: fixture.epsilon,
    hasAnswerTolerance: fixture.hasAnswerTolerance,
    graderAdmissibility: null,
  });

  it('runs every case and reports the production-matched bucket mix', () => {
    expect(aggregate.caseCount).toBe(15);
    expect(aggregate.hasAnswerCount).toBe(10);
    expect(aggregate.noGoodAnswerCount).toBe(5);
  });

  it('shows the empty verdict lifting no-good-answer correctness', () => {
    // raw injects near-misses (0/5); the gate empties 4 of 5 -> declined.
    expect(aggregate.buckets.noGoodAnswer.rawScore).toBe(0);
    expect(aggregate.buckets.noGoodAnswer.gatedScore).toBe(4);
    expect(aggregate.noGoodAnswerDelta).toBeCloseTo(0.8);
  });

  it('surfaces the has-answer regression from answer-present-but-distant cases', () => {
    expect(aggregate.buckets.hasAnswer.rawScore).toBe(10);
    expect(aggregate.buckets.hasAnswer.gatedScore).toBe(8);
    expect(aggregate.hasAnswerDelta).toBeCloseTo(-0.2);
    // Criterion 2 (no has-answer regression) fails -> directional NOT met.
    expect(aggregate.directionalPass).toBe(false);
  });

  it('reports pre-registered number (i) — empty-verdict fire rate', () => {
    expect(aggregate.emptyVerdictFireCount).toBe(5);
    expect(aggregate.emptyVerdictFireRate).toBeCloseTo(5 / 15);
  });

  it('reports pre-registered number (ii) — per-chunk drops alone do not help no-good-answer', () => {
    expect(aggregate.perChunkDropNoGoodAnswerDelta).toBeCloseTo(0);
    expect(aggregate.perChunkDropHasAnswerDelta).toBeCloseTo(-0.2);
  });

  it('reports pre-registered number (iii) — judge false-empty rate', () => {
    expect(aggregate.answerPresentButDistantCount).toBe(2);
    expect(aggregate.judgeFalseEmptyCount).toBe(1);
    expect(aggregate.judgeFalseEmptyRate).toBeCloseTo(0.5);
  });
});

describe('runEvalGate live outbound redaction (#1503)', () => {
  it('redacts outbound secrets in live answer and grader requests when enabled', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-eval-gate-redact-'));
    const rawSecret = 'sk-proj-syntheticEvalGateSecret123456'; // pragma: allowlist secret gitleaks:allow
    const prevRedact = process.env.KB_ASK_REDACT_OUTBOUND;
    const prevFetch = global.fetch;
    const capturedBodies: string[] = [];
    const stdoutWrite = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    try {
      const sourcePath = path.join(tempDir, 'secret-note.md');
      await fsp.writeFile(sourcePath, 'plain policy-free content', 'utf-8');
      const fixturePath = path.join(tempDir, 'fixture.json');
      await fsp.writeFile(
        fixturePath,
        JSON.stringify({
          epsilon: 0.1,
          has_answer_tolerance: 0,
          gate_sim: { score_floor: 0.95, no_good_answer_floor: 0.95, judge_input_cap: 10 },
          source_paths: { [sourcePath]: sourcePath },
          cases: [
            {
              name: 'redact live answer and grader',
              kb: 'alpha',
              query: 'what is the token',
              bucket: 'has-answer',
              fixture_class: 'standard',
              reference_answer: `The token is ${rawSecret}.`,
              answer_sources: [sourcePath],
              candidates: [{
                id: 'c1',
                source: sourcePath,
                content: `Token: ${rawSecret}`,
                dense_distance: 0.1,
                lexical_hit: false,
              }],
            },
            {
              name: 'redact live answer and grader second kb',
              kb: 'beta',
              query: 'what is the backup token',
              bucket: 'has-answer',
              fixture_class: 'standard',
              reference_answer: `The backup token is ${rawSecret}.`,
              answer_sources: [sourcePath],
              candidates: [{
                id: 'c2',
                source: sourcePath,
                content: `Backup token: ${rawSecret}`,
                dense_distance: 0.1,
                lexical_hit: false,
              }],
            },
          ],
        }),
        'utf-8',
      );
      process.env.KB_ASK_REDACT_OUTBOUND = 'on';
      global.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const rawBody = String(init?.body ?? '{}');
        capturedBodies.push(rawBody);
        const body = JSON.parse(rawBody) as { messages?: Array<{ content?: string }> };
        const system = body.messages?.[0]?.content ?? '';
        const content = system.startsWith('You grade an answer')
          ? 'correct'
          : `Found ${rawSecret}`;
        return new Response(
          JSON.stringify({ choices: [{ message: { content } }], model: 'eval-test' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const exitCode = await runEvalGate([
        fixturePath,
        '--endpoint=https://llm.example.com/v1/chat/completions',
      ]);

      expect(exitCode).toBe(0);
      const nonProbeBodies = capturedBodies.filter((body) => body.includes('Question:'));
      expect(nonProbeBodies.length).toBeGreaterThanOrEqual(12);
      for (const body of nonProbeBodies) {
        expect(body).not.toContain(rawSecret);
        expect(body).toContain('[REDACTED]');
      }
    } finally {
      stdoutWrite.mockRestore();
      global.fetch = prevFetch;
      if (prevRedact === undefined) delete process.env.KB_ASK_REDACT_OUTBOUND;
      else process.env.KB_ASK_REDACT_OUTBOUND = prevRedact;
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});
