import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
const PACKAGE_ROOT = path.resolve(BIN_DIR, '..');

const {
  generateApplicationPreparationPackage,
  loadGroundedCandidateSource,
  buildTailoredCvDraft,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cv-tailor.mjs')).href);

const {
  analyzeJobDescription,
  validateAndGroundAuthoredDraft,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cv-intelligence.mjs')).href);

const { matchCandidateToJob } = await import(pathToFileURL(path.join(BIN_DIR, 'job-matching.mjs')).href);
const { extractPdfText } = await import(pathToFileURL(path.join(BIN_DIR, 'resume-data.mjs')).href);
const { NATIVE_PDF_ENGINE_ID } = await import(pathToFileURL(path.join(BIN_DIR, 'pdf-engine.mjs')).href);

function makeBenchWs(prefix = 'veycraft-bench-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'guardrails.yaml'), path.join(dir, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'invariants.txt'), path.join(dir, 'config', 'invariants.txt'));
  return dir;
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function writeFullStackCandidate(ws) {
  const cvMd = [
    '# Software Engineer',
    'Name: Tariq Mansour',
    'Email: tariq.mansour@synthetic.example',
    'Phone: +20 100 555 9090',
    'Location: Cairo, Egypt',
    'GitHub: https://github.com/tariq-synthetic',
    '',
    '## Summary',
    'Software engineer with 5 years of experience building web applications and backend services.',
    '',
    '## Skills',
    'CSS, Git, Docker, React, Next.js, TypeScript, Node.js, PostgreSQL, Redis, Playwright',
    '',
    '## Experience',
    '### Software Engineer | NileRetail (2022-01 - Present)',
    '- Maintained internal warehouse inventory spreadsheets and monthly CSV exports.',
    '- Engineered TypeScript and Next.js storefront checkout flows paired with Node.js and PostgreSQL APIs, cutting checkout p95 latency by 34%.',
    '- Built Playwright end-to-end regression suites covering 45 critical payment paths.',
    '### Junior Web Developer | CairoDigital (2020-03 - 2021-12)',
    '- Updated marketing landing pages and brochure assets.',
    '- Built React admin tables and Redis-cached REST endpoints serving 30k daily active users.',
    '',
    '## Projects',
    '- StaticBlogGen (HTML, CSS): Personal static blog template.',
    '- OrderPulse (TypeScript, React, Node.js, PostgreSQL): Real-time merchant order tracking dashboard with idempotent webhook retries.',
    '- LedgerReplay (Node.js, PostgreSQL, Redis): Deterministic financial event replay engine with SHA-256 verification.',
    '- RTL-Kit (React, TypeScript, CSS, WCAG): Bilingual RTL/LTR accessible UI component library.',
    '',
    '## Education',
    '- B.Sc. Computer Science, Alexandria University (2019)',
  ].join('\n');
  fs.writeFileSync(path.join(ws, 'context', 'cv.md'), cvMd, 'utf8');

  const resumeData = {
    schema_version: '1.0',
    contact: { name: 'Tariq Mansour', email: 'tariq.mansour@synthetic.example', phone: '+20 100 555 9090', location: 'Cairo, Egypt' },
    headline: 'Software Engineer',
    summary: 'Software engineer with 5 years of experience building web applications and backend services.',
    github_url: 'https://github.com/tariq-synthetic',
    skills_order: ['CSS', 'Git', 'Docker', 'React', 'Next.js', 'TypeScript', 'Node.js', 'PostgreSQL', 'Redis', 'Playwright'],
    skills_with_years: { CSS: 5, Git: 5, Docker: 3, React: 4, 'Next.js': 3, TypeScript: 4, 'Node.js': 5, PostgreSQL: 4, Redis: 3, Playwright: 2 },
    experience: [
      {
        title: 'Software Engineer',
        company: 'NileRetail',
        start_date: '2022-01',
        end_date: 'Present',
        is_current: true,
        bullets: [
          'Maintained internal warehouse inventory spreadsheets and monthly CSV exports.',
          'Engineered TypeScript and Next.js storefront checkout flows paired with Node.js and PostgreSQL APIs, cutting checkout p95 latency by 34%.',
          'Built Playwright end-to-end regression suites covering 45 critical payment paths.',
        ],
      },
      {
        title: 'Junior Web Developer',
        company: 'CairoDigital',
        start_date: '2020-03',
        end_date: '2021-12',
        is_current: false,
        bullets: [
          'Updated marketing landing pages and brochure assets.',
          'Built React admin tables and Redis-cached REST endpoints serving 30k daily active users.',
        ],
      },
    ],
    projects: [
      { title: 'StaticBlogGen', tech: 'HTML, CSS', description: 'Personal static blog template.' },
      { title: 'OrderPulse', tech: 'TypeScript, React, Node.js, PostgreSQL', description: 'Real-time merchant order tracking dashboard with idempotent webhook retries.' },
      { title: 'LedgerReplay', tech: 'Node.js, PostgreSQL, Redis', description: 'Deterministic financial event replay engine with SHA-256 verification.' },
      { title: 'RTL-Kit', tech: 'React, TypeScript, CSS, WCAG', description: 'Bilingual RTL/LTR accessible UI component library.' },
    ],
    education: [{ degree: 'B.Sc. Computer Science', institution: 'Alexandria University', end_date: '2019' }],
    fact_provenance: { source: 'context/cv.md', owner_verified: true, verified_facts: ['5 years experience', '34% latency reduction', '30k DAU', '45 payment paths'] },
  };
  fs.writeFileSync(path.join(ws, 'context', 'resume-data.json'), JSON.stringify(resumeData, null, 2), 'utf8');
}

test('1. Benchmark — Full Stack Engineer (strongly qualified, competing projects, AI-authored draft grounding & native PDF)', () => {
  const ws = makeBenchWs();
  try {
    writeFullStackCandidate(ws);
    const cvHashBefore = sha256File(path.join(ws, 'context', 'cv.md'));

    const job = {
      title: 'Senior Full-Stack Engineer (TypeScript / React / Node.js)',
      company: 'FinScale Cloud',
      url: 'https://boards.greenhouse.io/finscale/jobs/101',
      location: 'Remote',
      required_skills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL'],
      preferred_skills: ['Next.js', 'Redis', 'Playwright', 'GraphQL'],
      description: 'Own end-to-end TypeScript, React, Node.js, and PostgreSQL checkout and merchant billing flows with low latency and automated E2E reliability. Preferred: Next.js, Redis caching, Playwright tests, GraphQL.',
    };

    const authoredDraft = {
      schema_version: 2,
      headline: 'Full-Stack Software Engineer — TypeScript, React & Node.js',
      summary: 'Full-stack engineer with 5 years of verified experience building TypeScript, React, Next.js, and PostgreSQL web platforms, including checkout flows that cut p95 latency by 34% and admin portals serving 30k daily active users.',
      skills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL', 'Next.js', 'Redis', 'Playwright', 'Docker', 'Git', 'CSS'],
      experience: [
        {
          title: 'Software Engineer',
          company: 'NileRetail',
          date_range: '2022-01 - Present',
          bullets: [
            'Built TypeScript and Next.js checkout flows backed by Node.js and PostgreSQL APIs, cutting checkout p95 latency by 34%.',
            'Implemented Playwright end-to-end regression suites protecting 45 critical payment paths.',
            'Maintained internal warehouse inventory spreadsheets and monthly CSV exports.',
          ],
        },
        {
          title: 'Junior Web Developer',
          company: 'CairoDigital',
          date_range: '2020-03 - 2021-12',
          bullets: [
            'Developed React admin tables and Redis-cached REST endpoints serving 30k daily active users.',
            'Updated marketing landing pages and brochure assets.',
          ],
        },
      ],
      projects: [
        { title: 'OrderPulse', tech: 'TypeScript, React, Node.js, PostgreSQL', description: 'Built a real-time merchant order tracking dashboard with idempotent webhook retries aligned to end-to-end full-stack billing reliability.', code_verified: true, relevance_score: 26 },
        { title: 'LedgerReplay', tech: 'Node.js, PostgreSQL, Redis', description: 'Deterministic financial event replay engine with SHA-256 verification.', code_verified: true, relevance_score: 18 },
      ],
    };

    const res = generateApplicationPreparationPackage(ws, {
      job,
      linkedJobId: 'bench-fs-101',
      authoredDraft,
      home: ws,
    });

    assert.equal(res.ok, true);
    assert.equal(res.pdf.engine, NATIVE_PDF_ENGINE_ID);
    assert.equal(sha256File(path.join(ws, 'context', 'cv.md')), cvHashBefore, 'Original CV must remain untouched');
    assert.equal(res.submission_authorized, false);
    assert.equal(res.job_analysis.job_family, 'full_stack');
    assert.equal(res.draft.summary_source, 'ai_authored_grounded_summary');
    assert.equal(/Relevant verified stack for this role:/i.test(res.draft.summary), false, 'Must not contain robotic keyword-list boilerplate');
    assert.equal(res.tailoring_strategy.ranked_projects[0].title, 'OrderPulse', 'OrderPulse must outrank StaticBlogGen for Full-Stack JD');
    assert.equal(res.ats_quality.keyword_match_does_not_guarantee_ats_compatibility, true);
    assert.equal(res.ats_quality.dimensions.job_keyword_coverage.required_pct, 100);
    assert.equal(res.ats_quality.dimensions.pdf_extraction_and_reading_order.passed, true);
    assert.equal(res.ats_quality.dimensions.factual_integrity.passed, true);
    assert.equal(/graphql/i.test(res.extracted_pdf_text), false, 'Unmet preferred skill GraphQL must not be fabricated');

    // Verify change-report.md preserves ISO date ranges without false-positive [redacted-phone]
    const changeMd = fs.readFileSync(path.join(ws, res.manifest.artifacts.change_report_md), 'utf8');
    assert.equal(changeMd.includes('[redacted-phone]'), false, 'ISO date range 2020-03 - 2021-12 must not be redacted as phone');
    assert.ok(changeMd.includes('## 2. Project Selection & Ranking'));
    assert.ok(changeMd.includes('## 8. 5-Dimension ATS Quality Assessment'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('2. Benchmark — Backend Engineer (partially qualified, missing mandatory Kubernetes & Kafka, project ranking)', () => {
  const ws = makeBenchWs();
  try {
    writeFullStackCandidate(ws);
    const job = {
      title: 'Senior Backend Distributed Systems Engineer',
      company: 'CoreSettle',
      url: 'https://boards.greenhouse.io/coresettle/jobs/202',
      location: 'Remote',
      required_skills: ['Node.js', 'PostgreSQL', 'Redis', 'Kubernetes', 'Kafka'],
      preferred_skills: ['Docker', 'TypeScript'],
      description: 'Architect fault-tolerant Node.js, PostgreSQL, and Redis settlement APIs deployed on Kubernetes with Kafka event streaming. High reliability and p95 latency optimization required.',
    };

    const res = generateApplicationPreparationPackage(ws, {
      job,
      linkedJobId: 'bench-be-202',
      home: ws,
    });

    assert.equal(res.ok, true);
    assert.equal(res.job_analysis.job_family, 'backend');
    assert.equal(res.tailoring_strategy.ranked_projects[0].title, 'LedgerReplay', 'LedgerReplay (Node.js/PostgreSQL/Redis settlement) must rank #1 for Backend JD');
    assert.equal(res.tailoring_strategy.project_order_changed, true);
    assert.ok(res.change_report.unmet_requirements.required_skills.includes('Kubernetes'));
    assert.ok(res.change_report.unmet_requirements.required_skills.includes('Kafka'));
    assert.equal(/kubernetes/i.test(res.extracted_pdf_text), false, 'Missing required Kubernetes must stay out of PDF');
    assert.equal(/kafka/i.test(res.extracted_pdf_text), false, 'Missing required Kafka must stay out of PDF');
    assert.equal(/Relevant verified stack for this role:/i.test(res.draft.summary), false, 'Deterministic summary must also avoid robotic boilerplate');
    assert.equal(res.ats_quality.dimensions.job_keyword_coverage.required_matched, 3);
    assert.equal(res.ats_quality.dimensions.job_keyword_coverage.required_total, 5);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Benchmark — Frontend Engineer (competing projects, RTL/accessibility focus, preferred vs. mandatory)', () => {
  const ws = makeBenchWs();
  try {
    writeFullStackCandidate(ws);
    const job = {
      title: 'Senior Frontend Engineer (React / Design Systems)',
      company: 'ArabiaUI',
      url: 'https://jobs.ashbyhq.com/arabiaui/303',
      location: 'Remote',
      required_skills: ['React', 'TypeScript', 'CSS'],
      preferred_skills: ['Next.js', 'Playwright'],
      description: 'Lead React, TypeScript, and CSS design system architecture with WCAG accessibility, RTL bilingual support, and Core Web Vitals performance.',
    };

    const res = generateApplicationPreparationPackage(ws, {
      job,
      linkedJobId: 'bench-fe-303',
      home: ws,
    });

    assert.equal(res.ok, true);
    assert.equal(res.job_analysis.job_family, 'frontend');
    assert.equal(res.tailoring_strategy.ranked_projects[0].title, 'RTL-Kit', 'RTL-Kit (React/TypeScript/CSS/WCAG) must rank #1 for Frontend Design Systems JD');
    assert.equal(res.tailoring_strategy.project_order_changed, true);
    assert.equal(res.ats_quality.dimensions.job_keyword_coverage.required_pct, 100);
    assert.equal(res.ats_quality.dimensions.job_keyword_coverage.preferred_pct, 100);
    assert.equal(res.ats_quality.dimensions.pdf_extraction_and_reading_order.passed, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. Benchmark — AI/ML Engineer (impressive code-verified GitHub projects, limited formal work history, missing CUDA)', () => {
  const ws = makeBenchWs();
  try {
    fs.writeFileSync(path.join(ws, 'context', 'cv.md'), [
      '# Junior AI / Python Engineer',
      'Name: Salma Adel',
      'Email: salma.adel@synthetic.example',
      'GitHub: https://github.com/salma-synthetic',
      'Skills: Python, FastAPI, Docker, PostgreSQL, Machine Learning',
      '## Experience',
      '### Software Engineering Intern | DataBridge (2024-06 - 2024-12)',
      '- Built Python FastAPI ingestion endpoints for document evaluation pipelines.',
      '## Projects',
      '- StaticPortfolio (HTML, CSS): Personal website.',
      '## Education',
      '- B.Sc. Computer Engineering, Cairo University (2024)',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(ws, 'context', 'resume-data.json'), JSON.stringify({
      schema_version: '1.0',
      contact: { name: 'Salma Adel', email: 'salma.adel@synthetic.example', location: 'Cairo, Egypt' },
      headline: 'Junior AI / Python Engineer',
      summary: 'Computer engineering graduate building Python ML evaluation tools and FastAPI services.',
      github_url: 'https://github.com/salma-synthetic',
      skills_order: ['Python', 'FastAPI', 'Docker', 'PostgreSQL', 'Machine Learning'],
      skills_with_years: { Python: 2, FastAPI: 1, Docker: 1, PostgreSQL: 1, 'Machine Learning': 2 },
      experience: [
        {
          title: 'Software Engineering Intern',
          company: 'DataBridge',
          start_date: '2024-06',
          end_date: '2024-12',
          is_current: false,
          bullets: ['Built Python FastAPI ingestion endpoints for document evaluation pipelines.'],
        },
      ],
      projects: [{ title: 'StaticPortfolio', tech: 'HTML, CSS', description: 'Personal website.' }],
      education: [{ degree: 'B.Sc. Computer Engineering', institution: 'Cairo University', end_date: '2024' }],
      fact_provenance: { source: 'context/cv.md', owner_verified: true, verified_facts: ['Python FastAPI ingestion endpoints'] },
    }, null, 2), 'utf8');

    // Authorized local GitHub project dossier distinguishing code-verified vs. README-only claims
    fs.writeFileSync(path.join(ws, 'context', 'github-projects.md'), [
      '# GitHub Projects Dossier',
      '',
      '## EvalHarness-LLM',
      '- Verification: code-verified from source AST and unit tests',
      '- Stack: Python, FastAPI, Machine Learning, Docker',
      '- Deterministic LLM evaluation and RAG retrieval scoring harness with regression gates.',
      '',
      '## UnverifiedReadmeDemo',
      '- Verification: README claim only (not code-verified)',
      '- Stack: Python',
      '- Claimed 10x speedup in README (requires_user_confirmation).',
    ].join('\n'), 'utf8');

    const job = {
      title: 'AI/ML Engineer (LLM Evaluation & Python)',
      company: 'EvalLabs AI',
      url: 'https://jobs.lever.co/evallabs/404',
      location: 'Remote',
      required_skills: ['Python', 'Machine Learning', 'FastAPI', 'Kubernetes'],
      preferred_skills: ['Docker', 'PostgreSQL'],
      description: 'Build Python and FastAPI LLM evaluation harnesses, RAG pipelines, and Machine Learning serving services deployed on Kubernetes.',
    };

    const res = generateApplicationPreparationPackage(ws, {
      job,
      linkedJobId: 'bench-ai-404',
      home: ws,
    });

    assert.equal(res.ok, true);
    assert.equal(res.job_analysis.job_family, 'ai_ml');
    assert.match(res.tailoring_strategy.section_emphasis, /Project-forward/i, 'Limited formal work history + strong code-verified project must select Project-forward emphasis');
    assert.equal(res.tailoring_strategy.ranked_projects[0].title, 'EvalHarness-LLM', 'Code-verified EvalHarness-LLM must rank #1 ahead of StaticPortfolio and README-only repo');
    assert.equal(res.tailoring_strategy.ranked_projects[0].code_verified, true);
    assert.equal(/10x/i.test(res.extracted_pdf_text), false, 'requires_user_confirmation README claim must be held back from PDF');
    assert.equal(/kubernetes/i.test(res.extracted_pdf_text), false, 'Missing required Kubernetes must stay out of PDF');
    assert.equal(res.ats_quality.dimensions.pdf_extraction_and_reading_order.passed, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Deterministic anti-hallucination gate blocks fabricated metrics, unmet skills, fake employers, and AI clichés in AI-authored drafts', () => {
  const ws = makeBenchWs();
  try {
    writeFullStackCandidate(ws);
    const candidateSource = loadGroundedCandidateSource(ws, { home: ws });
    const job = {
      title: 'Backend Engineer',
      company: 'GuardCo',
      url: 'https://boards.greenhouse.io/guardco/jobs/505',
      required_skills: ['Node.js', 'PostgreSQL', 'Kubernetes'],
      description: 'Node.js, PostgreSQL, Kubernetes.',
    };
    const matchReport = matchCandidateToJob(candidateSource.candidate_match_ctx, job);
    const jobAnalysis = analyzeJobDescription(job, matchReport);

    // 5a. Fabricated percentage metric (95% not in verified source)
    assert.throws(
      () => buildTailoredCvDraft({
        candidateSource,
        job,
        matchReport,
        root: ws,
        home: ws,
        authoredDraft: {
          headline: 'Backend Engineer',
          summary: 'Cut cloud spending by 95% across all services.',
          skills: ['Node.js', 'PostgreSQL'],
          experience: [{ title: 'Software Engineer', company: 'NileRetail', date_range: '2022-01 - Present', bullets: ['Built APIs.'] }],
        },
      }),
      /anti_hallucination_violation:.*95%/i,
    );

    // 5b. Unmet required skill injected into authored summary
    assert.throws(
      () => buildTailoredCvDraft({
        candidateSource,
        job,
        matchReport,
        root: ws,
        home: ws,
        authoredDraft: {
          headline: 'Backend Engineer',
          summary: 'Built Node.js and Kubernetes microservices.',
          skills: ['Node.js', 'PostgreSQL'],
          experience: [{ title: 'Software Engineer', company: 'NileRetail', date_range: '2022-01 - Present', bullets: ['Built APIs.'] }],
        },
      }),
      /anti_hallucination_violation:.*Kubernetes/i,
    );

    // 5c. Invented employer
    assert.throws(
      () => buildTailoredCvDraft({
        candidateSource,
        job,
        matchReport,
        root: ws,
        home: ws,
        authoredDraft: {
          headline: 'Backend Engineer',
          summary: 'Backend engineer with 5 years of experience in Node.js and PostgreSQL.',
          skills: ['Node.js', 'PostgreSQL'],
          experience: [{ title: 'Principal Engineer', company: 'FakeBigTech Inc.', date_range: '2022-01 - Present', bullets: ['Built APIs.'] }],
        },
      }),
      /anti_hallucination_violation:.*FakeBigTech/i,
    );

    // 5d. Banned AI cliché rejected
    const badCliche = validateAndGroundAuthoredDraft({
      headline: 'Backend Engineer',
      summary: 'Spearheaded synergy across Node.js platforms.',
      skills: ['Node.js'],
      experience: [{ title: 'Software Engineer', company: 'NileRetail', date_range: '2022-01 - Present', bullets: ['Built APIs.'] }],
    }, { candidateSource, evidenceDossier: { verified_text_corpus: 'Node.js' }, jobAnalysis });
    assert.equal(badCliche.valid, false);
    assert.ok(badCliche.errors.some(e => /Banned AI cliché/i.test(e)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('6. Phase 3 adversarial grounding (all 8 unsupported claim classes blocked), legitimate paraphrase accepted, and explicit draft_mode labeling', () => {
  const ws = makeBenchWs();
  try {
    writeFullStackCandidate(ws);
    const candidateSource = loadGroundedCandidateSource(ws, { home: ws });
    const job = {
      title: 'Senior Full-Stack Engineer',
      company: 'AdversarialCo',
      url: 'https://boards.greenhouse.io/adversarialco/jobs/606',
      required_skills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL'],
      preferred_skills: ['GraphQL', 'Redis'],
      description: 'TypeScript, React, Node.js, PostgreSQL. Preferred: GraphQL, Redis.',
    };
    const matchReport = matchCandidateToJob(candidateSource.candidate_match_ctx, job);
    const baseValid = {
      headline: 'Full-Stack Software Engineer',
      summary: 'Full-stack engineer with 5 years of verified experience in TypeScript, React, Node.js, and PostgreSQL, cutting checkout p95 latency by 34%.',
      skills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL', 'Redis'],
      experience: [
        {
          title: 'Software Engineer',
          company: 'NileRetail',
          date_range: '2022-01 - Present',
          bullets: [
            // Legitimate professional paraphrase of verified bullet (preserves facts & 34% metric!)
            'Architected low-latency TypeScript and Next.js checkout flows backed by PostgreSQL and Node.js APIs, reducing checkout p95 latency by 34%.',
            'Automated 45 critical payment regression paths with Playwright end-to-end test suites.',
          ],
        },
      ],
    };

    // 6a. Legitimate professional paraphrase MUST PASS cleanly and mark draft_mode = ai_authored_grounded
    const okDraft = buildTailoredCvDraft({ candidateSource, job, matchReport, root: ws, home: ws, authoredDraft: baseValid });
    assert.equal(okDraft.draft.draft_mode, 'ai_authored_grounded');

    // 6b. Deterministic fallback without authoredDraft MUST explicitly label draft_mode = deterministic_fallback
    const fallbackDraft = buildTailoredCvDraft({ candidateSource, job, matchReport, root: ws, home: ws });
    assert.equal(fallbackDraft.draft.draft_mode, 'deterministic_fallback');

    // 6c. Adversarial attacks: all unsupported claims must be blocked
    const attacks = [
      ['unmet preferred JD skill (GraphQL)', { ...baseValid, summary: `${baseValid.summary} Built GraphQL schemas.` }, /GraphQL/i],
      ['unverified technology/cloud (Terraform/AWS)', { ...baseValid, summary: `${baseValid.summary} Managed AWS infrastructure with Terraform.` }, /Terraform|AWS/i],
      ['unsupported leadership responsibility', { ...baseValid, summary: `${baseValid.summary} Managed a team and reported to CTO.` }, /leadership/i],
      ['unsupported team size', { ...baseValid, experience: [{ ...baseValid.experience[0], bullets: [...baseValid.experience[0].bullets, 'Led 12 engineers building TypeScript checkout APIs.'] }] }, /team-size/i],
      ['unverified written-out system scale', { ...baseValid, summary: `${baseValid.summary} Scaled checkout APIs to 10 million users.` }, /system scale/i],
      ['unsupported architecture claim (microservices)', { ...baseValid, summary: `${baseValid.summary} Migrated platform to serverless microservices.` }, /microservices|serverless/i],
      ['completely fabricated untraceable bullet', { ...baseValid, experience: [{ ...baseValid.experience[0], bullets: [...baseValid.experience[0].bullets, 'Negotiated international maritime shipping customs tariffs for Baltic freight.'] }] }, /lacks traceable evidence/i],
    ];
    for (const [label, badDraft, expectedRe] of attacks) {
      assert.throws(
        () => buildTailoredCvDraft({ candidateSource, job, matchReport, root: ws, home: ws, authoredDraft: badDraft }),
        expectedRe,
        `Adversarial attack "${label}" must be blocked`,
      );
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
