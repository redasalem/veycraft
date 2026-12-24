import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.job-hunter-os', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);

const {
  TAILORED_CV_DRAFT_SCHEMA_VERSION,
  analyzeJobDescription,
  buildCandidateEvidenceDossier,
  buildTailoringStrategy,
  synthesizeGroundedSummary,
  validateAndGroundAuthoredDraft,
  evaluateAtsQuality,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cv-intelligence.mjs')).href);

function makeTempWs(prefix = 'veycraft-cv-intel-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFixtureCandidate() {
  return {
    owner_verified: true,
    resume_data_source: 'context/resume-data.json',
    original_cv_ref: { path: 'assets/source-cv.pdf' },
    forbidden_skills: ['Kubernetes', 'Solidity'],
    resume_data: {
      headline: 'Senior Backend Engineer',
      summary: 'Backend engineer specializing in distributed Node.js APIs and PostgreSQL data layers.',
      skills_order: ['TypeScript', 'Node.js', 'PostgreSQL', 'Redis', 'Docker'],
      skills_with_years: { TypeScript: 5, 'Node.js': 6, PostgreSQL: 5, Redis: 4, Docker: 3 },
      work_history: [
        {
          employer: 'Acme Systems',
          title: 'Senior Backend Engineer',
          start_date: '2022-01',
          current: true,
          bullets: [
            'Built idempotent Node.js and TypeScript payment webhooks processing 200k daily events.',
            'Reduced PostgreSQL query latency by 40% through composite indexing and Redis caching.',
          ],
        },
        {
          employer: 'Beta Corp',
          title: 'Software Engineer',
          start_date: '2019-06',
          end_date: '2021-12',
          bullets: [
            'Maintained REST APIs and Docker deployment pipelines for SaaS dashboards.',
          ],
        },
      ],
      projects: [
        {
          title: 'Legacy Portfolio Site',
          tech: 'HTML, CSS',
          description: 'Static personal portfolio website.',
          code_verified: true,
        },
        {
          title: 'Ledger Queue Engine',
          tech: 'TypeScript, Node.js, PostgreSQL, Redis',
          description: 'Event-driven billing ledger and settlement webhook queue.',
          code_verified: true,
        },
      ],
      fact_provenance: {
        verified_facts: [{ claim: 'Delivered 99.9% uptime across payment services.' }],
        inferred_facts: ['Assumed familiarity with GraphQL schemas.'],
        missing_info: ['No confirmed Kubernetes production experience.'],
      },
    },
  };
}

function makeFixtureJob() {
  return {
    title: 'Senior Backend Engineer (Payments)',
    company: 'PayFlow',
    description: [
      'Own and architect distributed event-driven billing APIs using TypeScript, Node.js, and PostgreSQL.',
      'Collaborate cross-functional with product manager partners and participate in code review.',
      'Improve p95 latency and reliability for checkout webhooks across Redis-backed queues.',
      'Requires 4+ years of relevant experience with TypeScript, Node.js, and PostgreSQL.',
    ].join('\n'),
    required_skills: ['TypeScript', 'Node.js', 'PostgreSQL', 'Kubernetes'],
    preferred_skills: ['Redis', 'Docker', 'Kubernetes'],
  };
}

function makeFixtureMatchReport() {
  return {
    score: 82,
    dimensions: {
      skills: {
        matched_required: ['TypeScript', 'Node.js', 'PostgreSQL'],
        matched_preferred: ['Redis', 'Docker'],
      },
      experience: { required_years: 4 },
    },
    missing_requirements: {
      required_skills: ['Kubernetes'],
      preferred_skills: ['Terraform'],
      mandatory_failures: [],
    },
  };
}

test('TAILORED_CV_DRAFT_SCHEMA_VERSION is 2', () => {
  assert.equal(TAILORED_CV_DRAFT_SCHEMA_VERSION, 2);
});

test('analyzeJobDescription extracts seniority, family, domains, separated skills, years, and gaps', () => {
  const analysis = analyzeJobDescription(makeFixtureJob(), makeFixtureMatchReport());
  assert.equal(analysis.title, 'Senior Backend Engineer (Payments)');
  assert.equal(analysis.company, 'PayFlow');
  assert.equal(analysis.seniority, 'senior');
  assert.equal(analysis.job_family, 'backend');
  assert.ok(analysis.product_domains.includes('fintech / payments'));
  assert.ok(analysis.required_skills.includes('TypeScript'));
  assert.ok(analysis.required_skills.includes('Kubernetes'));
  // Kubernetes appears in required_skills and must NOT be duplicated in preferred_skills
  assert.equal(analysis.preferred_skills.includes('Kubernetes'), false);
  assert.ok(analysis.preferred_skills.includes('Redis'));
  assert.equal(analysis.experience_requirements.min_years, 4);
  assert.ok(analysis.core_responsibilities.length >= 2);
  assert.ok(analysis.architecture_expectations.includes('Distributed / Event-Driven Systems'));
  assert.ok(analysis.collaboration_expectations.includes('Cross-functional product/design partnership'));
  assert.ok(analysis.expected_outcomes.includes('Latency & performance optimization'));
  assert.deepEqual(analysis.unmet_requirements.required_skills, ['Kubernetes']);
  assert.deepEqual(analysis.unmet_requirements.preferred_skills, ['Terraform']);
  const tsCtx = analysis.contextual_keywords.find(k => k.skill === 'TypeScript');
  assert.equal(tsCtx?.priority, 'required');
  assert.match(tsCtx?.context || '', /TypeScript/);
});

test('buildCandidateEvidenceDossier classifies multi-source facts and filters private/NDA GitHub entries', () => {
  const ws = makeTempWs();
  const home = makeTempWs('veycraft-home-');
  try {
    fs.mkdirSync(path.join(ws, 'context'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'context', 'profile.md'),
      '# Profile\n- Based in Cairo and available for remote EU/US backend teams.\n',
    );
    fs.writeFileSync(
      path.join(ws, 'context', 'github-projects.md'),
      [
        '## Open Webhook CLI',
        'Stack: Node.js, TypeScript',
        'Verification: code-verified',
        '- Built deterministic webhook replay tool for REST APIs.',
        '',
        '## Readme Prototype',
        'Stack: Python',
        'Source: README only',
        '- Claims fast data parsing from README notes.',
        '',
        '## Secret Client Repo',
        'Stack: Rust',
        'Confidential NDA repository — do not publish.',
        '- Internal client billing rewrite.',
      ].join('\n'),
    );

    const dossier = buildCandidateEvidenceDossier(ws, makeFixtureCandidate(), {
      userCorrections: { confirmed_facts: ['Completed internal Redis failover drill in 2024.'] },
      home,
    });

    assert.equal(dossier.owner_verified_source, true);
    assert.ok(dossier.sources_loaded.includes('context/profile.md'));
    assert.ok(dossier.sources_loaded.includes('context/github-projects.md'));
    assert.ok(dossier.sources_loaded.includes('assets/source-cv.pdf'));
    assert.ok(dossier.classified_facts.owner_verified.length >= 5);
    assert.equal(dossier.classified_facts.user_confirmed_additions.length, 1);
    assert.match(dossier.classified_facts.user_confirmed_additions[0].claim, /Redis failover drill/);
    assert.ok(dossier.classified_facts.inferred_or_unverified.some(f => f.kind === 'github_readme_claim'));
    assert.ok(dossier.classified_facts.inferred_or_unverified.some(f => f.kind === 'inferred'));
    assert.equal(dossier.classified_facts.missing_information.length, 1);
    // Private/NDA repo must be excluded from projects_pool and verified corpus
    const titles = dossier.projects_pool.map(p => p.title);
    assert.ok(titles.includes('Open Webhook CLI'));
    assert.ok(titles.includes('Readme Prototype'));
    assert.equal(titles.includes('Secret Client Repo'), false);
    assert.equal(dossier.verified_text_corpus.includes('Secret Client Repo'), false);
    // Profile highlight included, unverified README claim not promoted to owner_verified
    assert.match(dossier.verified_text_corpus, /Cairo/);
    assert.equal(
      dossier.classified_facts.owner_verified.some(f => f.claim.includes('Readme Prototype')),
      false,
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('buildTailoringStrategy re-ranks projects by job relevance and separates 4 skill tiers', () => {
  const candidate = makeFixtureCandidate();
  const jobAnalysis = analyzeJobDescription(makeFixtureJob(), makeFixtureMatchReport());
  const evidenceDossier = buildCandidateEvidenceDossier(null, candidate);

  const strategy = buildTailoringStrategy({
    jobAnalysis,
    evidenceDossier,
    verifiedSkills: [
      { original: 'TypeScript', norm: 'TypeScript', years: 5 },
      { original: 'Node.js', norm: 'Node.js', years: 6 },
      { original: 'PostgreSQL', norm: 'PostgreSQL', years: 5 },
      { original: 'Redis', norm: 'Redis', years: 4 },
      { original: 'Docker', norm: 'Docker', years: 3 },
      { original: 'CSS', norm: 'CSS', years: 2 },
    ],
    tailoredExperience: [
      {
        company: 'Beta Corp',
        title: 'Software Engineer',
        relevance_score: 2,
        bullets: candidate.resume_data.work_history[1].bullets,
      },
      {
        company: 'Acme Systems',
        title: 'Senior Backend Engineer',
        relevance_score: 9,
        bullets: candidate.resume_data.work_history[0].bullets,
      },
    ],
    matchReport: makeFixtureMatchReport(),
  });

  // Ledger Queue Engine matches TS/Node/PostgreSQL/Redis/fintech and must outrank Legacy Portfolio Site
  assert.equal(strategy.ranked_projects[0].title, 'Ledger Queue Engine');
  assert.equal(strategy.project_order_changed, true);
  assert.equal(strategy.prioritized_experiences[0].company, 'Acme Systems');
  assert.deepEqual(strategy.skills_grouped.strongly_evidenced_core, ['TypeScript', 'Node.js', 'PostgreSQL']);
  assert.deepEqual(strategy.skills_grouped.relevant_supporting, ['Redis', 'Docker']);
  assert.deepEqual(strategy.skills_grouped.additional_technologies, ['CSS']);
  assert.equal(strategy.skills_grouped.requires_confirmation.length, 1);
  assert.match(strategy.skills_grouped.requires_confirmation[0], /Kubernetes/);
  assert.deepEqual(strategy.requirements_evidence.strongly_evidenced, ['TypeScript', 'Node.js', 'PostgreSQL']);
  assert.deepEqual(strategy.requirements_evidence.unmet_required, ['Kubernetes']);
  assert.equal(strategy.match_score_100, 82);
  // First bullet matches 2 required skills + metric (score 8) vs second bullet 1 required + metric (score 5)
  assert.ok(strategy.top_achievement?.text.includes('200k'));
});

test('synthesizeGroundedSummary preserves aligned summaries, augments partial ones, and composes when absent', () => {
  const candidate = makeFixtureCandidate();
  const jobAnalysis = analyzeJobDescription(makeFixtureJob(), makeFixtureMatchReport());
  const evidenceDossier = buildCandidateEvidenceDossier(null, candidate);
  const strategy = buildTailoringStrategy({
    jobAnalysis,
    evidenceDossier,
    verifiedSkills: [
      { original: 'TypeScript', norm: 'TypeScript', years: 5 },
      { original: 'Node.js', norm: 'Node.js', years: 6 },
      { original: 'PostgreSQL', norm: 'PostgreSQL', years: 5 },
    ],
    tailoredExperience: [{ company: 'Acme Systems', title: 'Senior Backend Engineer', bullets: candidate.resume_data.work_history[0].bullets }],
  });

  // 1. Already-aligned source summary stays untouched
  const kept = synthesizeGroundedSummary({
    originalHeadline: 'Senior Backend Engineer',
    originalSummary: 'Senior backend engineer building distributed TypeScript, Node.js, and PostgreSQL payment systems in production.',
    strategy,
    jobAnalysis,
  });
  assert.equal(kept.changed, false);

  // 2. Partial source summary gets one grounded sentence referencing top ranked project
  const augmented = synthesizeGroundedSummary({
    originalHeadline: 'Senior Backend Engineer',
    originalSummary: 'Focused engineer with a strong track record delivering reliable backend APIs for growing SaaS teams.',
    strategy,
    jobAnalysis,
  });
  assert.equal(augmented.changed, true);
  assert.match(augmented.summary, /Ledger Queue Engine/);
  assert.doesNotMatch(augmented.summary, /Relevant verified stack for this role:/i);

  // 3. Absent summary is composed strictly from headline + verified stack + top project
  const composed = synthesizeGroundedSummary({
    originalHeadline: 'Senior Backend Engineer',
    originalSummary: '',
    strategy,
    jobAnalysis,
  });
  assert.equal(composed.changed, true);
  assert.match(composed.summary, /^Senior Backend Engineer specializing in TypeScript/);
  assert.match(composed.summary, /Ledger Queue Engine/);
});

test('validateAndGroundAuthoredDraft accepts grounded drafts and blocks hallucinations, clichés, and placeholders', () => {
  const candidateSource = makeFixtureCandidate();
  const jobAnalysis = analyzeJobDescription(makeFixtureJob(), makeFixtureMatchReport());
  const evidenceDossier = buildCandidateEvidenceDossier(null, candidateSource);

  const validDraft = {
    headline: 'Senior Backend Engineer',
    summary: 'Backend engineer specializing in TypeScript, Node.js, and PostgreSQL payment APIs.',
    skills: ['TypeScript', 'Node.js', 'PostgreSQL', 'Redis'],
    experience: [
      {
        title: 'Senior Backend Engineer',
        company: 'Acme Systems',
        date_range: '2022-01 - Present',
        bullets: [
          'Built idempotent Node.js and TypeScript payment webhooks handling 200k daily events.',
          'Cut PostgreSQL query latency by 40% via composite indexing and Redis caching.',
        ],
      },
    ],
    projects: [
      {
        title: 'Ledger Queue Engine',
        tech: 'TypeScript, Node.js, PostgreSQL, Redis',
        description: 'Event-driven billing ledger and settlement webhook queue.',
      },
    ],
  };

  assert.deepEqual(
    validateAndGroundAuthoredDraft(validDraft, { candidateSource, evidenceDossier, jobAnalysis }),
    { valid: true, errors: [] },
  );

  // Unmet skill, fabricated metric, fabricated team size, placeholder, fake employer, leadership claim, watchlist tech
  const badDraft = {
    ...validDraft,
    summary: '{{SUMMARY}} Managed a team of 12 engineers using Kubernetes and AWS, cutting latency by 75% across 10 million users.',
    experience: [
      {
        title: 'VP of Engineering',
        company: 'InventedCorp',
        date_range: '2020 - 2024',
        bullets: ['Pioneered aerospace propulsion telemetry firmware in Fortran.'],
      },
    ],
  };
  const badRes = validateAndGroundAuthoredDraft(badDraft, { candidateSource, evidenceDossier, jobAnalysis });
  assert.equal(badRes.valid, false);
  const joined = badRes.errors.join('\n');
  assert.match(joined, /placeholder/i);
  assert.match(joined, /Kubernetes/);
  assert.match(joined, /AWS/);
  assert.match(joined, /75%/);
  assert.match(joined, /10 million/i);
  assert.match(joined, /team of 12 engineers/i);
  assert.match(joined, /managed a team/i);
  assert.match(joined, /InventedCorp/);
  assert.match(joined, /lacks traceable evidence anchors/i);

  // Non-object / missing required fields fail cleanly
  assert.equal(validateAndGroundAuthoredDraft(null, { candidateSource, evidenceDossier, jobAnalysis }).valid, false);
  assert.equal(validateAndGroundAuthoredDraft({}, { candidateSource, evidenceDossier, jobAnalysis }).valid, false);
});

test('evaluateAtsQuality separates all 5 dimensions and flags structure/boilerplate issues', () => {
  const candidate = makeFixtureCandidate();
  const jobAnalysis = analyzeJobDescription(makeFixtureJob(), makeFixtureMatchReport());
  const evidenceDossier = buildCandidateEvidenceDossier(null, candidate);
  const strategy = buildTailoringStrategy({
    jobAnalysis,
    evidenceDossier,
    verifiedSkills: [
      { original: 'TypeScript', norm: 'TypeScript', years: 5 },
      { original: 'Node.js', norm: 'Node.js', years: 6 },
      { original: 'PostgreSQL', norm: 'PostgreSQL', years: 5 },
      { original: 'Redis', norm: 'Redis', years: 4 },
      { original: 'Docker', norm: 'Docker', years: 3 },
    ],
    tailoredExperience: [{ company: 'Acme Systems', title: 'Senior Backend Engineer', bullets: candidate.resume_data.work_history[0].bullets }],
  });

  const goodEval = evaluateAtsQuality({
    draft: {
      summary: 'Focused backend engineer building TypeScript, Node.js, and PostgreSQL payment systems.',
      experience: [{ bullets: candidate.resume_data.work_history[0].bullets }],
    },
    jobAnalysis,
    strategy,
    pdfValidation: {
      valid: true,
      embedded_fonts: ['IBMPlexSansArabic-Regular'],
      extracted_chars: 1200,
      extracted_words: 180,
      layout_metrics: { overflow_count: 0, overlap_count: 0, orphan_heading_count: 0 },
    },
  });
  assert.equal(goodEval.keyword_match_does_not_guarantee_ats_compatibility, true);
  assert.equal(goodEval.dimensions.job_keyword_coverage.required_pct, 75);
  // preferred_skills has Redis, Docker, Terraform (3 total; 2 matched = 67%)
  assert.equal(goodEval.dimensions.job_keyword_coverage.preferred_pct, 67);
  assert.equal(goodEval.dimensions.evidence_coverage.strongly_evidenced_required, 3);
  assert.equal(goodEval.dimensions.evidence_coverage.unmet_required, 1);
  assert.equal(goodEval.dimensions.resume_readability_and_structure.passed, true);
  assert.equal(goodEval.dimensions.pdf_extraction_and_reading_order.checked, true);
  assert.equal(goodEval.dimensions.pdf_extraction_and_reading_order.passed, true);
  assert.equal(goodEval.dimensions.factual_integrity.passed, true);
  assert.equal(goodEval.dimensions.factual_integrity.submission_authorized, false);

  const issueEval = evaluateAtsQuality({
    draft: {
      summary: `Relevant verified stack for this role: ${'TypeScript, '.repeat(45)}`,
      experience: [{ bullets: ['x'.repeat(260)] }],
    },
    jobAnalysis,
    strategy,
    pdfValidation: null,
  });
  assert.equal(issueEval.dimensions.resume_readability_and_structure.passed, false);
  assert.equal(issueEval.dimensions.resume_readability_and_structure.boilerplate_free_summary, false);
  assert.equal(issueEval.dimensions.resume_readability_and_structure.issues.length, 3);
  assert.equal(issueEval.dimensions.pdf_extraction_and_reading_order.checked, false);
  assert.equal(issueEval.dimensions.pdf_extraction_and_reading_order.passed, null);
});
