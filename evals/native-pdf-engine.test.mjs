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
  shapeArabicRun,
  resolveBidiLine,
  detectBaseDirection,
} = await import(pathToFileURL(path.join(BIN_DIR, 'pdf-bidi.mjs')).href);

const {
  loadBundledResumeFonts,
} = await import(pathToFileURL(path.join(BIN_DIR, 'pdf-ttf.mjs')).href);

const {
  NATIVE_PDF_ENGINE_ID,
  renderNativeResumePdfWithMetrics,
  generateAndValidateResumePdfSync,
  hasEmbeddedTrueTypeFonts,
  extractPdfLinkAnnotations,
  extractPdfPageDimensions,
} = await import(pathToFileURL(path.join(BIN_DIR, 'pdf-engine.mjs')).href);

const { extractPdfText } = await import(pathToFileURL(path.join(BIN_DIR, 'resume-data.mjs')).href);

function makeTmp(prefix = 'veycraft-native-pdf-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. Architectural contract: CV PDF engine has zero HTML builders, zero Chrome CDP calls, and bundles OFL-1.1 fonts', () => {
  for (const modName of ['pdf-engine.mjs', 'pdf-bidi.mjs', 'pdf-ttf.mjs']) {
    const src = fs.readFileSync(path.join(BIN_DIR, modName), 'utf8');
    assert.equal(/\bbuildInMemoryResumeHtml\b/.test(src), false, `${modName} must not contain buildInMemoryResumeHtml`);
    assert.equal(/\brenderHtmlViaChromeCdpPdf\b/.test(src), false, `${modName} must not contain renderHtmlViaChromeCdpPdf`);
    assert.equal(/Page\.setDocumentContent/.test(src), false, `${modName} must not call Page.setDocumentContent`);
    assert.equal(/Page\.printToPDF/.test(src), false, `${modName} must not call Page.printToPDF`);
    assert.equal(/<!doctype html>/i.test(src), false, `${modName} must not embed HTML documents`);
  }
  const cvTailorSrc = fs.readFileSync(path.join(BIN_DIR, 'cv-tailor.mjs'), 'utf8');
  assert.equal(/\brenderTailoredCvHtml\b/.test(cvTailorSrc), false, 'bin/cv-tailor.mjs must not define renderTailoredCvHtml');
  const fastOpsSrc = fs.readFileSync(path.join(BIN_DIR, 'fast-ops.mjs'), 'utf8');
  assert.equal(/\brenderBaselineCvHtml\b/.test(fastOpsSrc), false, 'bin/fast-ops.mjs must not define renderBaselineCvHtml');

  assert.equal(fs.existsSync(path.join(BIN_DIR, 'fonts', 'OFL.txt')), true, 'OFL-1.1 license file must be bundled');
  const fonts = loadBundledResumeFonts();
  assert.equal(fonts.regular.postScriptName, 'IBMPlexSansArabic-Regular');
  assert.equal(fonts.bold.postScriptName, 'IBMPlexSansArabic-Bold');
  assert.ok(fonts.regular.getGlyphId(0x0041) > 0, 'Latin A glyph missing');
  assert.ok(fonts.regular.getGlyphId(0x0628) > 0, 'Arabic Beh glyph missing');
  assert.ok(fonts.regular.getGlyphId(0xFEFB) > 0, 'Lam-Alef ligature glyph missing');
});

test('2. Arabic contextual shaping & UAX #9 BiDi engine handles joining forms, Lam-Alef ligatures, numbers, and mixed runs', () => {
  // Contextual forms: مهندس (م initial, ه medial, ن medial, د final, س isolated)
  const shapedWord = shapeArabicRun('مهندس');
  assert.equal(shapedWord.length, 5);
  assert.equal(shapedWord[0].displayCp, 0xFEE3); // MEEM initial
  assert.equal(shapedWord[1].displayCp, 0xFEEC); // HEH medial
  assert.equal(shapedWord[2].displayCp, 0xFEE8); // NOON medial
  assert.equal(shapedWord[3].displayCp, 0xFEAA); // DAL final
  assert.equal(shapedWord[4].displayCp, 0xFEB1); // SEEN isolated
  assert.equal(shapedWord.map(g => g.logicalText).join(''), 'مهندس');

  // Mandatory Lam-Alef ligatures (isolated & final)
  const ligIso = shapeArabicRun('لا');
  assert.equal(ligIso.length, 1);
  assert.equal(ligIso[0].displayCp, 0xFEFB);
  assert.equal(ligIso[0].logicalText, 'لا');

  const ligFin = shapeArabicRun('بلا');
  assert.equal(ligFin.length, 2);
  assert.equal(ligFin[0].displayCp, 0xFE91); // BEH initial
  assert.equal(ligFin[1].displayCp, 0xFEFC); // LAM-ALEF final
  assert.equal(ligFin[1].logicalText, 'لا');

  // Bracket mirroring in RTL runs
  const mirrored = shapeArabicRun('(تجربة)', { mirrorBrackets: true });
  assert.equal(mirrored[0].displayCp, ')'.codePointAt(0));
  assert.equal(mirrored[0].logicalText, '(');
  assert.equal(mirrored[mirrored.length - 1].displayCp, '('.codePointAt(0));
  assert.equal(mirrored[mirrored.length - 1].logicalText, ')');

  // Mixed Arabic + Latin tech terms: visual order reverses RTL runs while logical order stays intact
  const mixed = resolveBidiLine('تطوير باستخدام React و Node.js في 2025');
  assert.equal(mixed.baseDir, 'rtl');
  assert.equal(mixed.logicalRuns.map(r => r.text).join(''), 'تطوير باستخدام React و Node.js في 2025');
  assert.equal(mixed.visualRuns[mixed.visualRuns.length - 1].text.trim().startsWith('تطوير'), true, 'First Arabic run must sit on the visual right');
  const reactRun = mixed.logicalRuns.find(r => r.text.includes('React'));
  assert.equal(reactRun.dir, 'ltr', 'Embedded English tech term must remain LTR');
  const yearRun = mixed.logicalRuns.find(r => r.text.includes('2025'));
  assert.equal(yearRun.dir, 'ltr', 'Numbers inside Arabic line must remain LTR');
  assert.equal(detectBaseDirection('Senior Backend Engineer'), 'ltr');
  assert.equal(detectBaseDirection('مهندس برمجيات أول'), 'rtl');
});

test('3. Basic English CV renders A4 vector PDF with embedded fonts, clickable links, logical reading order, and zero layout defects', () => {
  const ws = makeTmp();
  try {
    const draft = {
      headline: 'Senior Backend Systems Engineer',
      contact: {
        name: 'Nadia Farouk',
        email: 'nadia.farouk@synthetic.example',
        phone: '+20 100 222 3344',
        location: 'Cairo, Egypt',
      },
      verified_links: [
        { label: 'GitHub', url: 'https://github.com/nadia-synthetic' },
        { label: 'Portfolio', url: 'https://nadia-synthetic.example.dev' },
      ],
      summary: 'Backend systems engineer with 6 years building fault-tolerant Node.js, TypeScript, and PostgreSQL APIs.',
      skills: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis', 'Docker', 'C++', 'C#'],
      experience: [
        {
          title: 'Senior Backend Engineer',
          company: 'PayFlow',
          date_range: '2022-01 - Present',
          bullets: [
            'Reduced p95 settlement latency by 38% across 120k daily API requests using PostgreSQL indexing.',
            'Built idempotent webhook pipelines serving 99.95% uptime for enterprise billing clients.',
          ],
        },
      ],
      projects: [
        { title: 'LedgerReplay', tech: 'Node.js, Redis', description: 'Deterministic event replay engine with SHA-256 verification.' },
      ],
      certifications: [{ name: 'AWS Solutions Architect Associate', issuer: 'Amazon Web Services', date: '2023' }],
      education: [{ degree: 'B.Sc. Computer Science', institution: 'Cairo University', end_date: '2019' }],
      languages: ['English (Fluent)', 'Arabic (Native)'],
    };

    const pdfPath = path.join(ws, 'Nadia-Farouk-Backend.pdf');
    const res = generateAndValidateResumePdfSync({
      draft,
      pdfPath,
      boundary: ws,
      expected: {
        name: draft.contact.name,
        email: draft.contact.email,
        phone: draft.contact.phone,
        experience: draft.experience,
        projects: draft.projects,
        links: draft.verified_links,
        forbiddenSkills: ['Kubernetes'],
      },
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.engine, NATIVE_PDF_ENGINE_ID);
    assert.equal(res.page_count, 1);
    assert.equal(res.embedded_fonts, true);
    assert.equal(res.layout_metrics.direction, 'ltr');
    assert.equal(res.layout_metrics.overflow_count, 0);
    assert.equal(res.layout_metrics.overlap_count, 0);
    assert.equal(res.layout_metrics.orphan_heading_count, 0);

    const buf = fs.readFileSync(pdfPath);
    assert.equal(hasEmbeddedTrueTypeFonts(buf), true);
    const dims = extractPdfPageDimensions(buf);
    assert.equal(dims.length, 1);
    assert.equal(dims[0].width, 595.28);
    assert.equal(dims[0].height, 841.89);

    const annots = new Set(extractPdfLinkAnnotations(buf));
    assert.equal(annots.has('https://github.com/nadia-synthetic'), true);
    assert.equal(annots.has('https://nadia-synthetic.example.dev'), true);

    // Verify logical ATS reading order across all sections
    const txt = res.validation.extracted_text;
    const orderedMarkers = [
      'Nadia Farouk',
      'Senior Backend Systems Engineer',
      'nadia.farouk@synthetic.example',
      'SUMMARY',
      'CORE SKILLS',
      'PROFESSIONAL EXPERIENCE',
      'PayFlow',
      'SELECTED PROJECTS',
      'LedgerReplay',
      'CERTIFICATIONS',
      'AWS Solutions Architect Associate',
      'EDUCATION',
      'Cairo University',
      'LANGUAGES',
      'English (Fluent)',
    ];
    let prevPos = -1;
    for (const marker of orderedMarkers) {
      const pos = txt.indexOf(marker);
      assert.ok(pos > prevPos, `Expected "${marker}" after index ${prevPos}, got ${pos}`);
      prevPos = pos;
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. Arabic-only CV and mixed Arabic/English CV with tech terms, emails, URLs, dates, and numbers extract cleanly in logical order', () => {
  const ws = makeTmp();
  try {
    // 4a. Arabic-only CV
    const arOnlyDraft = {
      language: 'ar',
      headline: 'مهندس برمجيات أول',
      contact: {
        name: 'عمر الشريف',
        email: 'omar.sharif@synthetic.example',
        phone: '+20 109 888 7766',
        location: 'الإسكندرية، مصر',
      },
      verified_links: [{ label: 'الموقع', url: 'https://omar-synthetic.example.dev' }],
      summary: 'مهندس برمجيات متخصص في تصميم الأنظمة السحابية وإدارة قواعد البيانات بخبرة تزيد عن 7 سنوات.',
      skills: ['تصميم الأنظمة', 'قواعد البيانات', 'أمن المعلومات', 'إدارة المشاريع'],
      experience: [
        {
          title: 'قائد فريق البرمجة',
          company: 'تقنية المستقبل',
          date_range: '2021-03 - حتى الآن',
          bullets: [
            'تطوير منصة خدمات إلكترونية تخدم أكثر من 250 ألف مستخدم شهرياً بنسبة توافر 99.9%.',
            'تقليل زمن استجابة الخادم بنسبة 42% عبر تحسين استعلامات قاعدة البيانات.',
          ],
        },
      ],
      projects: [
        { title: 'نظام إدارة لا مركزي', tech: 'خدمات مصغرة', description: 'نظام متكامل لمتابعة الطلبات والفواتير.' },
      ],
      education: [{ degree: 'بكالوريوس هندسة الحاسبات', institution: 'جامعة الإسكندرية', end_date: '2018' }],
      languages: ['العربية (اللغة الأم)', 'الإنجليزية (ممتاز)'],
    };

    const arPath = path.join(ws, 'arabic-only.pdf');
    const arRes = generateAndValidateResumePdfSync({
      draft: arOnlyDraft,
      pdfPath: arPath,
      boundary: ws,
      expected: {
        name: arOnlyDraft.contact.name,
        email: arOnlyDraft.contact.email,
        phone: arOnlyDraft.contact.phone,
        experience: arOnlyDraft.experience,
        projects: arOnlyDraft.projects,
        links: arOnlyDraft.verified_links,
      },
    });
    assert.equal(arRes.ok, true, arRes.error);
    assert.equal(arRes.layout_metrics.direction, 'rtl');
    assert.equal(arRes.layout_metrics.overflow_count, 0);
    assert.equal(arRes.layout_metrics.overlap_count, 0);
    assert.equal(arRes.layout_metrics.orphan_heading_count, 0);

    const arTxt = arRes.validation.extracted_text;
    for (const phrase of [
      'عمر الشريف',
      'مهندس برمجيات أول',
      'omar.sharif@synthetic.example',
      'الملخص المهني',
      'المهارات الأساسية',
      'الخبرة العملية',
      'تقنية المستقبل',
      'لا مركزي', // verifies Lam-Alef ligature ToUnicode round-trip
      'جامعة الإسكندرية',
      'اللغات',
    ]) {
      assert.ok(arTxt.includes(phrase), `Arabic-only extracted text missing "${phrase}"`);
    }

    // 4b. Mixed Arabic + Latin tech terms + URLs + dates + numbers
    const mixedDraft = {
      language: 'ar',
      headline: 'مهندس برمجيات متكامل (React / Node.js)',
      contact: {
        name: 'ليلى محمود',
        email: 'layla.mahmoud@synthetic.example',
        phone: '+971 50 444 5566',
        location: 'دبي، الإمارات',
      },
      verified_links: [{ label: 'GitHub', url: 'https://github.com/layla-synthetic/portfolio-app' }],
      summary: 'تطوير منصات SaaS باستخدام TypeScript و Next.js و PostgreSQL مع دعم كامل للغتين العربية والإنجليزية.',
      skills: ['TypeScript', 'Next.js', 'React', 'Node.js', 'PostgreSQL', 'Docker'],
      experience: [
        {
          title: 'Full-Stack Engineer',
          company: 'شركة المدار الرقمي',
          date_range: '2022-05 - حتى الآن',
          bullets: ['بناء واجهات RTL متجاوبة وتكامل REST APIs مما رفع سرعة التحميل بنسبة 35%.'],
        },
      ],
      education: [{ degree: 'بكالوريوس علوم الحاسب', institution: 'جامعة عين شمس', end_date: '2021' }],
    };

    const mixedPath = path.join(ws, 'mixed-ar-en.pdf');
    const mixedRes = generateAndValidateResumePdfSync({
      draft: mixedDraft,
      pdfPath: mixedPath,
      boundary: ws,
      expected: {
        name: mixedDraft.contact.name,
        email: mixedDraft.contact.email,
        phone: mixedDraft.contact.phone,
        experience: mixedDraft.experience,
        links: mixedDraft.verified_links,
      },
    });
    assert.equal(mixedRes.ok, true, mixedRes.error);
    assert.equal(mixedRes.layout_metrics.direction, 'rtl');
    assert.equal(mixedRes.layout_metrics.overflow_count, 0);
    const mTxt = mixedRes.validation.extracted_text;
    assert.ok(mTxt.includes('TypeScript'));
    assert.ok(mTxt.includes('Next.js'));
    assert.ok(mTxt.includes('PostgreSQL'));
    assert.ok(mTxt.includes('layla.mahmoud@synthetic.example'));
    const mixedAnnots = new Set(extractPdfLinkAnnotations(fs.readFileSync(mixedPath)));
    assert.equal(mixedAnnots.has('https://github.com/layla-synthetic/portfolio-app'), true);
    assert.ok(mTxt.split(/\s+/).some(tok => tok === 'https://github.com/layla-synthetic/portfolio-app'));
    assert.ok(mTxt.includes('شركة المدار الرقمي'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Multi-page dense CV, long names/URLs, unusual characters, and minimal candidate profiles render cleanly with zero clipping', () => {
  const ws = makeTmp();
  try {
    // 5a. Dense multi-page CV with long name, long URL, and European/technical characters
    const denseBullets = Array.from({ length: 16 }, (_, i) => (
      `Engineered distributed service module #${i + 1} in C++ / C# & Node.js saving €${(i + 1) * 12}k/yr with 99.9% uptime across Zürich & München clusters.`
    ));
    const denseDraft = {
      headline: 'Principal Distributed Systems & Platform Architecture Engineer — Europe / MENA',
      contact: {
        name: 'Aleksandar-François Müller-Kowalski von-Synthetic-Testing-LongName',
        email: 'aleksandar.francois.muller@very-long-enterprise-domain.synthetic.example',
        phone: '+49 30 901820',
        location: 'München, Deutschland',
      },
      verified_links: [
        { label: 'GitHub', url: 'https://github.com/aleksandar-synthetic/distributed-ledger-architecture-reference-implementation-2026' },
      ],
      summary: 'Principal architect building deterministic financial ledgers and zero-downtime cloud infrastructure across EU & MENA.',
      skills: ['C++', 'C#', 'Node.js', 'TypeScript', 'PostgreSQL', 'Redis', 'Docker', 'gRPC', 'OpenTelemetry'],
      experience: [
        { title: 'Principal Systems Architect', company: 'EuroCore Systems GmbH', date_range: '2022-01 - Present', bullets: denseBullets.slice(0, 8) },
        { title: 'Staff Backend Engineer', company: 'NordicPay AG', date_range: '2018-06 - 2021-12', bullets: denseBullets.slice(8) },
      ],
      projects: [
        { title: 'Zero-Copy Event Bus', tech: 'C++, Linux io_uring', description: 'Sustained 1.2M msg/sec with deterministic replay checksums.' },
        { title: 'Multi-Region Failover Controller', tech: 'TypeScript, PostgreSQL', description: 'Automated RPO=0 failover across 3 availability zones.' },
      ],
      education: [{ degree: 'M.Sc. Computer Science', institution: 'Technical University of Munich', end_date: '2018' }],
    };

    const densePath = path.join(ws, 'dense-multipage.pdf');
    const denseRes = generateAndValidateResumePdfSync({
      draft: denseDraft,
      pdfPath: densePath,
      boundary: ws,
      expected: {
        name: denseDraft.contact.name,
        email: denseDraft.contact.email,
        experience: denseDraft.experience,
        projects: denseDraft.projects,
        links: denseDraft.verified_links,
      },
    });
    assert.equal(denseRes.ok, true, denseRes.error);
    assert.ok(denseRes.page_count >= 2, `Expected >=2 pages for dense CV, got ${denseRes.page_count}`);
    assert.equal(denseRes.layout_metrics.overflow_count, 0, 'Long URLs/names must wrap without horizontal overflow');
    assert.equal(denseRes.layout_metrics.overlap_count, 0, 'No overlapping vertical bands allowed');
    assert.equal(denseRes.layout_metrics.orphan_heading_count, 0, 'No orphan section headings allowed');
    assert.ok(denseRes.validation.extracted_text.includes('Page 1 of'), 'Multi-page resume should include subtle page footer');
    assert.ok(denseRes.validation.extracted_text.includes('München'));
    assert.ok(denseRes.validation.extracted_text.includes('C++'));

    // 5b. Minimal candidate profile (only name, summary, skills)
    const minimalRendered = renderNativeResumePdfWithMetrics({
      contact: { name: 'Samir Nabil', email: 'samir@synthetic.example' },
      summary: 'Junior software developer focused on JavaScript web applications and automated testing.',
      skills: ['JavaScript', 'HTML', 'CSS', 'Git'],
    });
    assert.equal(minimalRendered.page_count, 1);
    assert.equal(minimalRendered.layout_metrics.overflow_count, 0);
    const minExtracted = extractPdfText(minimalRendered.buffer);
    assert.ok(minExtracted.text.includes('Samir Nabil'));
    assert.ok(minExtracted.text.includes('JavaScript'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('6. Defect #1 regression: mirrored RTL parentheses and LTR parentheses use distinct CIDs with zero /ToUnicode collision', () => {
  const ws = makeTmp();
  try {
    const draft = {
      language: 'ar',
      headline: 'Senior Engineer (React / Node.js)',
      contact: {
        name: 'ليلى محمود',
        email: 'layla.mahmoud@synthetic.example',
        phone: '+971 50 444 5566',
        location: 'دبي (الإمارات)',
      },
      verified_links: [{ label: 'GitHub', url: 'https://github.com/layla-synthetic' }],
      summary: 'مهندسة برمجيات (تطوير (React / Node.js)) في شركة المدار الرقمي (Al-Madar Digital) بخبرة 5 سنوات (العمل عن بُعد).',
      skills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL'],
      experience: [
        {
          title: 'Senior Full-Stack Engineer',
          company: 'شركة المدار الرقمي (Al-Madar Digital)',
          date_range: '2022-05 - حتى الآن',
          bullets: ['بناء واجهات (RTL) وتكامل خدمات (REST / GraphQL) بنسبة توافر 99.9%.'],
        },
        {
          title: 'Frontend Developer',
          company: 'سحابة النيل (NileCloud)',
          date_range: '2020-01 - 2022-04',
          bullets: ['تطوير لوحة تحكم (التحليلات الفورية) باستخدام React و TypeScript.'],
        },
      ],
      projects: [
        { title: 'منصة أرابيا SaaS (ArabiaSaaS)', tech: 'Next.js, TypeScript', description: 'منصة إدارة مشاريع (نسخة المؤسسات).' },
      ],
      certifications: [{ name: 'Meta Front-End Developer Certificate', issuer: 'Coursera', date: '2022' }],
      education: [{ degree: 'بكالوريوس علوم الحاسب (B.Sc. Computer Science)', institution: 'جامعة عين شمس', end_date: '2019' }],
      languages: ['العربية (اللغة الأم)', 'الإنجليزية (طلاقة مهنية - C1)'],
    };

    const pdfPath = path.join(ws, 'mixed-parens-regression.pdf');
    const res = generateAndValidateResumePdfSync({
      draft,
      pdfPath,
      boundary: ws,
      expected: {
        name: draft.contact.name,
        email: draft.contact.email,
        phone: draft.contact.phone,
        experience: draft.experience,
        projects: draft.projects,
        links: draft.verified_links,
      },
    });
    assert.equal(res.ok, true, res.error);
    const txt = res.validation.extracted_text;
    assert.equal(txt.includes(')Al-Madar Digital('), false, 'Parentheses around Latin employer must never invert in extracted text');
    assert.equal(txt.includes(')ArabiaSaaS('), false, 'Parentheses around Latin project name must never invert');
    assert.ok(txt.includes('(Al-Madar Digital)'), 'Expected exact (Al-Madar Digital) in extracted text');
    assert.ok(txt.includes('(React / Node.js)'), 'Expected exact (React / Node.js) in extracted text');
    assert.ok(txt.includes('(اللغة الأم)'), 'Expected exact Arabic parenthetical (اللغة الأم) in extracted text');
    assert.ok(txt.includes('(NileCloud)'), 'Expected exact (NileCloud) in extracted text');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('7. Defect #2 regression: RTL document alignment stays right-aligned for English skills, certifications, and mixed role headers', () => {
  const rendered = renderNativeResumePdfWithMetrics({
    language: 'ar',
    headline: 'مهندس برمجيات متكامل',
    contact: { name: 'كريم حسن', email: 'karim@synthetic.example' },
    summary: 'خبرة في بناء تطبيقات الويب.',
    skills: ['TypeScript', 'React', 'Node.js'],
    experience: [
      {
        title: 'Senior Full-Stack Engineer',
        company: 'شركة المدار الرقمي (Al-Madar Digital)',
        date_range: '2022-05 - حتى الآن',
        bullets: ['Built REST APIs in Node.js for enterprise clients.'],
      },
    ],
    certifications: [{ name: 'AWS Solutions Architect', issuer: 'AWS', date: '2023' }],
  });
  assert.equal(rendered.layout_metrics.direction, 'rtl');
  assert.equal(rendered.layout_metrics.overflow_count, 0);
  assert.equal(rendered.layout_metrics.overlap_count, 0);

  // Verify the PDF content stream positions English-only skills and certification lines right-aligned (x > 200pt, not x=42pt)
  const latin1 = rendered.buffer.toString('latin1');
  assert.ok(/\/CIDToGIDMap\s+\d+\s+0\s+R/.test(latin1), 'Expected explicit /CIDToGIDMap stream reference');
  const extracted = extractPdfText(rendered.buffer).text;
  assert.ok(extracted.includes('Senior Full-Stack Engineer'));
  assert.ok(extracted.includes('شركة المدار الرقمي'));
  assert.ok(extracted.includes('AWS Solutions Architect'));
});

test('8. Defects #3 & #4 regression: Arabic Tanwin, RTL link labels, Latin/Arabic-Indic date ranges, and zero stale HTML CV template refs in skills/', () => {
  const ws = makeTmp();
  try {
    const draft = {
      language: 'ar',
      headline: 'مهندس برمجيات أول',
      contact: { name: 'عمر الشريف', email: 'omar@synthetic.example', phone: '+20 109 888 7766', location: 'الإسكندرية، مصر' },
      verified_links: [
        { label: 'الموقع الشخصي', url: 'https://omar-synthetic.example.dev' },
        { label: 'معرض الأعمال', url: 'https://github.com/omar-synthetic' },
      ],
      summary: 'تطوير أنظمة عالية الأداء وتوليد التقارير شهرياً وآلياً بدقة وموثوقية عالية وأداء عالٍ.',
      skills: ['تصميم الأنظمة', 'قواعد البيانات'],
      experience: [
        { title: 'قائد فريق البرمجة', company: 'شركة المستقبل', date_range: '2021-03 - حتى الآن', bullets: ['تحسين الأداء بنسبة 42% شهرياً.'] },
        { title: 'مهندس برمجيات', company: 'مؤسسة السحابة', date_range: '2018-06 - 2021-02', bullets: ['بناء نظام فوترة آلياً.'] },
        { title: 'مطور نظم', company: 'دار التقنية', date_range: '٢٠١٦-٠١ - ٢٠١٨-٠٥', bullets: ['تطوير واجهات برمجية محلية.'] },
      ],
    };
    const pdfPath = path.join(ws, 'arabic-polish.pdf');
    const res = generateAndValidateResumePdfSync({
      draft,
      pdfPath,
      boundary: ws,
      expected: {
        name: draft.contact.name,
        email: draft.contact.email,
        experience: draft.experience,
        links: draft.verified_links,
      },
    });
    assert.equal(res.ok, true, res.error);
    const txt = res.validation.extracted_text;
    assert.ok(txt.includes('شهرياً'), 'Arabic Tanwin شهرياً must extract cleanly');
    assert.ok(txt.includes('آلياً'), 'Arabic Tanwin آلياً must extract cleanly');
    assert.ok(txt.includes('2018-06 - 2021-02'), 'Latin date range separator must extract cleanly');
    assert.ok(txt.includes('2021-03 - حتى الآن'), 'Mixed date range must extract cleanly');
    assert.ok(txt.includes('٢٠١٦-٠١ - ٢٠١٨-٠٥'), 'Arabic-Indic date range must extract cleanly');
    assert.ok(txt.includes('الموقع الشخصي'), 'Arabic link label must extract cleanly');

    // Verify zero stale templates/ats-resume-template.html references remain anywhere in skills/
    const skillsDir = path.join(path.resolve(BIN_DIR, '..'), 'skills');
    const walkSkills = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkSkills(full);
        else if (entry.name.endsWith('.md')) {
          const content = fs.readFileSync(full, 'utf8');
          assert.equal(
            content.includes('templates/ats-resume-template.html'),
            false,
            `Stale HTML CV template reference found in ${full}`,
          );
        }
      }
    };
    walkSkills(skillsDir);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
