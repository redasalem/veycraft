<div dir="rtl" align="right">

<div align="center">

# Veycraft

**محرك تنفيذ محلي أول للوظائف والعمل الحر والنمو لوكلاء الذكاء الاصطناعي (63 مهارة، 11 أداة MCP للقراءة فقط): صفر تبعيات، Chrome CDP محلي + MCP للقراءة فقط، يجهّز سيرًا ذاتية PDF و`.docx` (بما فيها عربي RTL أصلي) من حقائق مؤكدة، ويعبّئ النماذج في Chrome المحلي، ويتوقف لموافقة بشرية صريحة قبل أي إرسال أو نشر.**

[![npm version](https://img.shields.io/npm/v/veycraft?color=cb3837&logo=npm)](https://www.npmjs.com/package/veycraft)
[![Glama MCP Grade A](https://img.shields.io/badge/Glama_MCP-Grade_A_(4.5%2F5)-2ea44f)](https://glama.ai/mcp/servers/redasalem/veycraft)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0_runtime_%2F_0_dev-2ea44f)](package.json)
[![CI](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml/badge.svg?branch=main)](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml)
[![Release v3.6.0](https://img.shields.io/badge/release-v3.6.0-0969da)](https://github.com/redasalem/veycraft/releases/tag/v3.6.0)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=node.js&logoColor=white)](package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**اللغة:** **العربية (RTL)** · **[English](README.md)**

[البدء السريع](#البدء-السريع) · [البنية ومسار العمل](#البنية-ومسار-العمل) · [القدرات الأساسية](#القدرات-الأساسية) · [نموذج الأمان](#نموذج-الأمان) · [التوافق والقيود](#التوافق-والقيود) · [الوثائق والروابط](#الوثائق-والروابط)

</div>

أغلب أدوات التقديم بالذكاء الاصطناعي إما تختلق مهارات غير حقيقية في سيرتك الذاتية أو ترسل طلبات عشوائية دون إذنك. يعمل **Veycraft** محليًا على Node.js 22+ بـ **`0` تبعيات تشغيل و`0` تبعيات تطوير**، ويتصل فقط بـ Chrome المحلي (`127.0.0.1`)، ومصمَّم بقاعدة **الإنسان في الحلقة كضمان أمان أساسي (Human-in-the-loop by design)**: يجهّز ملفات PDF/Word المخصصة ويقرأ الحقول الحية من DOM، ثم يتوقف عند شاشة مراجعة واحدة حتى تمنحه الموافقة الصريحة.

<div dir="ltr" align="left">

```bash
# جرّبه في أقل من 60 ثانية (بدون أي بيانات شخصية):
npx veycraft doctor                        # فحص الجاهزية والبيئة محليًا
npm install -g veycraft && veycraft init   # تهيئة المساحة ثم تشغيل /demo داخل أداة الـ AI
```

</div>

<p align="center">
  <img src="assets/veycraft-demo.gif" alt="عرض طرفية متحرك لـ Veycraft v3.1.1: التشغيل، تخصيص والتحقق من PDF، الرفع عبر Chrome CDP، القراءة الحية للـ DOM، المراجعة الموحّدة، بوابة الموافقة البشرية، والتوقف الآمن تحت dry_run: true" width="100%" />
</p>

> *سُجّل هذا العرض من تنفيذ حقيقي لأوامر Veycraft `v3.1.1` أمام خادم ATS محلي تجريبي على `127.0.0.1` داخل Chrome ببيانات افتراضية بالكامل (`dry_run: true`، `approve_before_submit`، `0` إرسالات خارجية).*
> *(سابقًا `job-hunter-os` — تحويلات GitHub، ومجلدات `~/.job-hunter-os` القديمة، وأوامر `job-hunter` و`job-hunter-os` ما زالت مدعومة.)*

---

## ماذا يفعل Veycraft؟

يفصل Veycraft بوضوح بين التجهيز المحلي الآمن والإرسال النهائي عبر مسار حتمي واحد:

**اكتشاف الوظائف والفرز** ← **تخصيص PDF موثّق** ← **فتح الصفحة عبر Chrome CDP** ← **رفع الـ PDF والتحقق منه** ← **تعبئة الحقول المؤكدة** ← **القراءة الحية للـ DOM** ← **المراجعة الموحّدة** ← **الموافقة البشرية الصريحة** ← **إرسال محلي محكوم لمحاولة واحدة** ← **توثيق الإيصال والمتابعة المحلية**

| المرحلة | ما يؤتمته Veycraft محليًا | ما يتطلب تدخل المستخدم |
|---|---|---|
| **استخراج السيرة والفرز** | يستخرج PDF/DOCX/MD/TXT/HTML إلى `context/resume-data.json`، ويمسح خلاصات RSS/Atom/JSON (`feed-scan`)، ويزيل التكرار ويحسب درجة التوافق حتميًا. | تأكيد الحقائق المستخرجة (`owner_verified: true`)، واختيار الوظائف (`shortlist`/`reject`)، ومراجعة المسودات المخصصة. |
| **توليد والتحقق من PDF** | يولّد ملف `resume.pdf` مخصصًا لكل وظيفة من الحقائق المؤكدة فقط مع التحقق من التنسيق والنص والروابط وبصمة SHA-256 دون تعديل سيرتك الأصلية. | اعتماد الصياغة المخصصة أو طلب تعديلات عند الحاجة. |
| **تعبئة المتصفح والقراءة الحية** | يفتح نموذج التقديم داخل ملف تعريف Chrome معزول (`127.0.0.1`)، ويرفع `resume.pdf`، ويملأ الحقول المؤكدة، ويترك الحقول المجهولة وكلمات المرور وحقول الفخ (honeypots) فارغة، ويتحقق بقراءة حية من DOM. | الإجابة عن الأسئلة الإلزامية غير المتوفرة محليًا (تُجمع مرة واحدة في طلب موحّد)، وتسجيل الدخول الخاص عند بوابات الدخول أو CAPTCHA/MFA. |
| **المراجعة والإرسال** | يعرض مراجعة موحّدة واحدة مرتبطة ببصمة `form_state_sha256` و`payload_sha256`، ويتحقق من 13 شرطًا مسبقًا، ويمنع المحاولات المحلية المكررة. | تفويض بشري صريح لمرة واحدة لكل طلب (`veycraft cdp approve-submit` ← `veycraft submit`، أو النقر اليدوي في Chrome) وتعديل `dry_run: false` عند الجاهزية للتشغيل الفعلي. |
| **الإيصالات والمتابعات** | يصنّف أدلة التأكيد الظاهرة على الصفحة، ويحفظ إيصالات محلية منقّحة، ويزامن السجل والفرز والواجهة، ويتتبع مواعيد المتابعة محليًا. | تأكيد الإيصالات التي تصل عبر البريد الإلكتروني فقط أو داخل إطارات خارجية، وإرسال أي رسائل متابعة خارجية بنفسك. |

---

## القدرات الأساسية

### توليد ملفات PDF والتحقق منها
- **محرك PDF أصيل بدون HTML أو متصفح (`bin/pdf-engine.mjs`, `bin/pdf-ttf.mjs`, `bin/pdf-bidi.mjs`, `bin/cv-tailor.mjs`):** يولّد السير الذاتية المخصصة والنسخة الأساسية مباشرةً من البيانات المهيكلة عبر عمليات رسم PDF متجهة مع تضمين خطوط مرخّصة بـ OFL-1.1 (`IBM Plex Sans Arabic` العادي والعريض مع جدول `/ToUnicode` لاستخراج النص)، وخوارزمية الاتجاه الثنائي UAX #9، وتشكيل وربط الحروف العربية (بما فيها لا المربوطة)، وروابط قابلة للنقر، والتحقق من ترتيب القراءة المنطقي ومنع القص والتداخل.
- **فحص البنية والمصداقية:** يتحقق من ترويسة `%PDF-`/`%%EOF`، وأبعاد الصفحات، واستخراج النص، والروابط، وبصمة SHA-256، وخلو الملف من العناصر النائبة أو المهارات المختلقة؛ ولا يعدّل السيرة الأصلية ولا يولّد سيرًا ذاتية بصيغة HTML.
- **محرك Word (`.docx`) أصيل بصفر تبعيات (`bin/docx-engine.mjs`):** يولّد ملفات `.docx` حقيقية مع فرض اتجاه من اليسار إلى اليمين (`LTR` / `en-US`) حتى تظهر السير الذاتية الإنجليزية منسّقة بدقة حتى على نسخ Microsoft Word العربية.
- **حزمة التسويق المتكاملة (`skills/57`–`61` — `/marketing-init`، `/marketing-plan`، `/marketing-seo`، `/marketing-content`، `/marketing-publish`):** سياق منتج/خدمة/براند شخصي موثّق داخل `logs/marketing/<slug>/`، وخطة إطلاق 4 أسابيع بـ AARRR وقناتين فقط (`1+1`)، ونصوص Julian Shapiro وSEO/GEO مع فلتر منع كليشيهات AI (عربي/إنجليزي)، ومحتوى المنصات وتواصل أول 20 عميل (`<= 75` كلمة مع تفويض LinkedIn الشخصي إلى `skills/linkedin-growth.md`)، وتجهيز النشر في المتصفح المرئي تحت بوابة `APPROVE PUBLISH` وروابط UTM وتحليلات `MIN_N = 5`.

### إدارة جلسات Chrome و CDP ونظام Runtime الموحّد (`veycraft runtime`)
- **محرك CDP محلي بصفر تبعيات (`bin/cdp-ops.mjs`):** يتصل حصريًا بالعنوان المحلي `127.0.0.1` عبر WebSocket المدمج في Node.js وملف تعريف معزول في `workspace/.chrome-profile/`.
- **نظام القدرات الموحّد والتوجيه التكيّفي (`bin/runtime-capabilities.mjs`, `schemas/runtime-capabilities.schema.json`, `veycraft runtime`):** يفصل بين قدرات الـ AI Host المعلنة (`declared_unverified`؛ وتظل غير المحددة `unknown`)، وقدرات الجهاز المفحوصة محليًا (النظام، الطرفية التفاعلية مقابل Background Shell، وتوفر Chrome)، وحالة جلسة المتصفح (`cdp_connected`، `os_window_detected`، `window_foreground`، `user_confirmed_visible`، `remote_cloud`). يقدّم إرشادات عملية بالعربية والإنجليزية حسب النظام وطريقة التثبيت (`local_repo` / `global_cli` / `npx`) مع دعم تفضيلات اختيارية في `config/runtime.json`، وتأكيد رؤية تفاعلي عبر TTY فقط (`veycraft runtime confirm-visible --port 9223`) منفصل تمامًا عن موافقة الإرسال (`can_submit: false` في Runtime؛ ويظل الإرسال محصورًا بـ `approve-submit` أو النقر اليدوي).
- **تثبيت التبويب والتعامل مع العوائق:** يربط الأوامر بمعرّف `targetId` القياسي، ويحافظ على التبويب النشط عبر التحويلات، ويعيد الاتصال بشكل محدود دون تبديل التبويبات خفية، ويفحص التحويلات ضد SSRF عبر اعتراض `Fetch`، ويتوقف بأمان أمام CAPTCHA وMFA وبوابات الدخول والإطارات الخارجية.

### رفع الملفات والتحقق من الإرفاق
- **قاعدة الرفع أولاً:** يرفع ملف `resume.pdf` المعتمد عبر `DOM.setFileInputFiles` / `Page.fileChooserOpened` قبل ملء الحقول النصية.
- **نطاق تحقق صادق:** يميّز بين `browser_input_file_selected` (اختيار الملف في حقل الإدخال) و`visible_attachment_confirmed` (ظهور اسم الملف أو شارة الإرفاق على الصفحة)، ويبقي `server_receipt_verified: false` حتى لا يُخلط بين رفع الملف وتأكيد إرسال الطلب.

### تعبئة النماذج والقراءة الحية للـ DOM
- **تعبئة مبنية على الحقائق المؤكدة (`bin/guided-fill.mjs`, `veycraft assist`):** يملأ الحقول المدعومة فقط من ملفات `context/` المؤكدة، ويترك الأسئلة المجهولة وكلمات المرور وحقول الـ honeypot فارغة، ويتحقق بقراءة حية لكل حقل (`read_back_stale` عند أي تغير لاحق).
- **تعبئة موحّدة منخفضة الاستهلاك:** يستخلص بنية النموذج محليًا (`browser-script distill-form`) ويملأ الحقول في جلسة WebSocket واحدة (`cdp fill-many --stdin` حتى لا تمر البيانات الشخصية في معاملات `argv`).

### المراجعة الموحّدة والموافقات المرتبطة بالطلب
- **آلة حالة موحّدة من 17 حالة (`bin/application-state.mjs`):** تفرض انتقالات صارمة من `discovered` حتى `resume_ready` و`upload_verified` و`fields_filling` و`ready_for_approval` و`approved_for_submission`.
- **مراجعة واحدة دون تسرّب موافقات:** تجمع الأسئلة الإلزامية الناقصة في طلب معلومات موحّد واحد، وتعرض مراجعة ما قبل الإرسال مرتبطة ببصمة `resume.pdf` و`form_state_sha256` و`payload_sha256`، وتميّز بين التعديلات فقط (`Case A`) والتفويض الصريح لطلب واحد (`Case B`). أي تعديل يلغي الموافقات السابقة فورًا.

### ضمانات الإرسال وتوثيق الإيصالات
- **إرسال محلي محكوم لمحاولة واحدة (`bin/submission-engine.mjs`, `veycraft submit`):** يتحقق من 13 شرطًا مسبقًا (الحالة، رمز غير مستهلك، تطابق `job_id` والرابط والنطاق و`targetId` وبصمة PDF واكتمال الحقول والقراءة الحية وبصمة الحمولة و`dry_run`)، ويستحوذ على قفل حصري `.submit.lock`، ويستهلك الرمز ذرّيًا من `submit-approvals.json`، وينفّذ نقرة إرسال واحدة كحد أقصى مع متابعة محكومة للتأكيد.
- **تصنيف صادق للنتائج والاستعادة (`bin/post-submit.mjs`, `veycraft receipt`):** يصنّف النتيجة بدقة إلى `submitted_confirmed` أو `submitted_unconfirmed` أو `submission_failed` أو `submission_uncertain` (اختفاء زر الإرسال أو كلمة عامة لا يُعدّ تأكيدًا)، ويحفظ إيصالات منقّحة (`receipt-attempt-*.json`)، ويحظر إعادة المحاولة التلقائية (`do_not_retry: true`) في الحالات الغامضة، مع دعم الاستعادة عبر `veycraft submit recover` و`veycraft receipt recover`.

### المتابعة المحلية وأدوات المنظومة
- **تتبع المتابعات محليًا (`veycraft followup`):** يدير حالات المتابعة (`scheduled`, `due`, `completed`, `postponed`, `not_needed`) بناءً على `follow_up_days` أو تاريخ يحدده المستخدم فقط — بدون خدمة خلفية وبدون إرسال رسائل تلقائية.
- **لوحة تحكم محلية وخادم MCP أصيل:** يضم واجهة ويب محلية على `127.0.0.1` (`veycraft ui`)، وخادم MCP للقراءة فقط بـ 11 أداة عبر `stdio` (`veycraft mcp`)، و63 مهارة Markdown تشمل تخصيص السيرة وتحسين LinkedIn وبناء البورتفوليو والعمل الحر والتسويق وإدارة GitHub بدون استنساخ ([`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md)).

### مركز قيادة العمل الحر (`veycraft freelance`)
- **نظام CRM محلي للعمل الحر (`bin/freelance-store.mjs`):** يسجّل فرص العمل الحر ويزيل التكرار عبر المصادر، ويوثّق أدلة العملاء، ويسجّل الردود والمتابعات، ويحفظ مسودات العروض بإصدارات متتابعة داخل تخزين خاص مستبعد من Git (`logs/freelance/mission-control.json`) مع قفل كاتب واحد ونسخ احتياطية واستعادة آمنة، بالإضافة إلى ترحيل آمن وغير مكرر من السجل القديم `tracker/freelance-proposals.md` عبر `veycraft freelance migrate --dry-run | --apply`.
- **ذكاء تقييم الفرص ومخاطر العملاء (`bin/freelance-intelligence.mjs`):** يطابق متطلبات المشاريع مع مهاراتك المؤكدة، ويحدد النواقص والغموض، ويفحص جدوى الميزانية مقارنة بالحد الأدنى، ويرصد المواعيد غير الواقعية والمتطلبات المشبوهة أو محاولات حقن الأوامر، ويقيّم مخاطر العميل بناءً على الأدلة المسجّلة فقط دون اختلاق درجات ثقة.
- **إعداد العروض والتسعير والموافقة البشرية (`veycraft freelance draft`, `proposal review|approve|submit`):** يولّد مسودات عروض واضحة خالية من العبارات المكررة مع تقديرات تسعير وتسليم ومخرجات واستثناءات وأسئلة توضيحية وتوجيهات تفاوض استشارية. يتطلب كل إرسال خارجي موافقة بشرية صريحة مربوطة ببصمة SHA-256 للحمولة، وأي تعديل على المسودة يبطل الموافقة السابقة تلقائيًا.
- **إدارة التسليم والدفاتر المحاسبية وتحليلات الأعمال (`bin/freelance-delivery.mjs`):** يدير اتفاقيات المشاريع المقبولة، والمراحل (Milestones)، والمهام والمخرجات، وجولات التعديلات وملاحظات العميل، وأدلة التسليم، وسجلات الدفعات المحاسبية متعددة العملات، وتحليلات الأعمال وتقارير Markdown (`veycraft freelance analytics`, `report`) مع الفصل التام بين الحقائق المسجّلة والتقديرات والبيانات الناقصة ([`docs/FREELANCE_MISSION_CONTROL.md`](docs/FREELANCE_MISSION_CONTROL.md)).

---

## البدء السريع

### المتطلبات
- **Node.js `>= 22.0.0`** (Windows وmacOS وLinux؛ WebSocket مدمج؛ `0` تبعيات npm).
- **اختياري:** متصفح Chrome أو Chromium أو Edge محلي (فقط للمساعدة في تعبئة النماذج على `127.0.0.1`؛ أما توليد ملفات PDF للسير الذاتية فيعمل محليًا بالكامل بدون متصفح). وPlaywright MCP وNotion MCP اختياريان تمامًا.

### 1. التثبيت والتهيئة

<div dir="ltr" align="left">

```bash
# تثبيت عالمي من npm (أو التشغيل مباشرة عبر npx دون تثبيت)
npm install -g veycraft

# تهيئة مساحة العمل وربط محرّرات الذكاء الاصطناعي المكتشفة دون حذف إعداداتك
veycraft init

# تشغيل معالج الإعداد في 60 ثانية وفحص الجاهزية (للقراءة فقط)
veycraft onboard
veycraft doctor
```

</div>

لعرض جميع الأوامر المدعومة في أي وقت:

<div dir="ltr" align="left">

```bash
veycraft --help
```

</div>

### 2. أقصر مسار آمن للتشغيل الأول

يعمل كل شيء محليًا مع `dry_run: true` افتراضيًا — يمكنك تجربة المسار بالكامل بأمان دون إرسال أي طلب خارجي:

<div dir="ltr" align="left">

```bash
# 1. استخراج سيرتك الذاتية محليًا (تبقى owner_verified: false حتى تؤكدها)
veycraft resume extract ./path/to/your-cv.pdf --write

# 2. مسح خلاصات RSS/Atom/JSON بصفر توكنز للـ LLM
veycraft feed-scan --all

# 3. استعراض الوظائف بعد إزالة التكرار واختيار وظيفة للقائمة المختصرة
veycraft triage list
veycraft triage shortlist <triage-id>

# 4. توليد ومراجعة حزمة PDF مخصصة وموثّقة بالحقائق
veycraft triage prepare <triage-id>
veycraft triage review <triage-id> --mark-reviewed

# 5. تعبئة الحقول المؤكدة في Chrome CDP والتوقف عند شاشة المراجعة الموحّدة
veycraft assist <triage-id> --auto-prepare

# 6. راجع النموذج في Chrome. عند الجاهزية للإرسال الفعلي (بعد ضبط dry_run: false):
#    اضغط Submit يدويًا في Chrome، أو أصدر رمز موافقة لمرة واحدة ونفّذ submit:
veycraft cdp approve-submit --job-id <job-id> --company "<company>" --url "<url>" --selector "<selector>"
veycraft submit <triage-id> --approval-token <token> --selector "<selector>"

# 7. التقاط دليل التأكيد بعد الإرسال ومتابعة المواعيد محليًا
veycraft receipt capture <triage-id> --user-submitted
veycraft followup list
```

</div>

لتشغيل لوحة التحكم المحلية على `127.0.0.1` أو تسجيل خادم MCP للقراءة فقط:

<div dir="ltr" align="left">

```bash
veycraft ui                          # لوحة تحكم محلية على 127.0.0.1 (0 طلبات خارجية)
veycraft sync-mcp --with-veycraft    # تسجيل خادم Veycraft MCP مع نسخ احتياطية .veycraft.bak
```

</div>

<details>
<summary>طرق تثبيت بديلة (npx، التثبيت العالمي، الاستنساخ من المصدر، وسكربتات التثبيت)</summary>

<div dir="ltr" align="left">

```bash
# التشغيل المباشر عبر npx
npx veycraft@latest init && npx veycraft@latest doctor

# مساحة عمل عالمية (~/.veycraft على macOS/Linux أو %USERPROFILE%\.veycraft على Windows)
npm install -g veycraft
veycraft init --global --ide all
veycraft doctor --global

# الاستنساخ من المصدر (بدون خطوة build)
git clone https://github.com/redasalem/veycraft.git && cd veycraft
node bin/cli.mjs doctor
```

</div>

سكربتات تثبيت قابلة للفحص (`--dry-run` / `--uninstall`): [`scripts/install.sh`](scripts/install.sh) (macOS/Linux) و[`scripts/install.ps1`](scripts/install.ps1) (Windows PowerShell). الأسماء البديلة القديمة `job-hunter` و`job-hunter-os` تعمل بنفس الكفاءة.

</details>

---

## البنية ومسار العمل

يفرض Veycraft فصلاً صارمًا بين التجهيز المؤتمت وبوابة التفويض البشري المستقلة لكل طلب:

<div dir="ltr" align="left">

```mermaid
flowchart TD
    A["1. Discover, Match & Triage<br/>feed-scan / match / triage"] --> B["2. Tailor & Validate PDF<br/>triage prepare (PDF-only + SHA-256)"]
    B --> C["3. Open Page & Upload PDF<br/>Chrome CDP 127.0.0.1 · upload_verified"]
    C --> D["4. Fill Verified Fields & Live Read-Back<br/>assist · 0 guesses · honeypots blank"]
    D --> E{"Missing Required<br/>Answers?"}
    E -- "Yes" --> F["One Consolidated Info Request<br/>User answers or corrects"]
    F --> D
    E -- "No (ready_for_approval)" --> G["5. Consolidated Pre-Submit Review<br/>PDF SHA-256 · Read-Back · Payload Hash"]
    G --> H{"Independent Per-Job<br/>Human Approval Gate"}
    H -- "Corrections (Case A) / Skip" --> D
    H -- "dry_run: true (Default)" --> I["Safe Stop Before Submit<br/>blocked_by: dry_run · 0 Submit clicks"]
    H -- "dry_run: false + Fresh One-Time Token" --> J["6. Guarded Single-Attempt Submit<br/>13 Preconditions · .submit.lock · Consume Token"]
    J --> K["7. Confirmation Polling & Durable Receipt<br/>submitted_confirmed | unconfirmed | uncertain | failed"]
    K --> L["8. 4-Way Local Sync & Follow-Up<br/>Ledger · Triage · UI · followup (0 auto-send)"]
```

</div>

لمراجعة تفاصيل البنية وقواعد الانتقال بين الحالات والفرق بين الضوابط الحتمية في الكود وتوجيهات المهارات، راجع [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) و[`docs/execution-safety.md`](docs/execution-safety.md).

---

## نموذج الأمان

تُفرض ضوابط الأمان برمجيًا (`bin/submission-engine.mjs`, `bin/cdp-ops.mjs`, `bin/application-state.mjs`, `bin/guided-fill.mjs`) بالتكامل مع [`config/guardrails.yaml`](config/guardrails.yaml):

- **الإعداد الافتراضي `dry_run: true`:** تعمل مراحل التجهيز والتحقق من PDF والرفع وتعبئة الحقول والقراءة الحية بشكل طبيعي، بينما يُحجب الإرسال النهائي تلقائيًا (`blocked_by: dry_run`) حتى تضبط `dry_run: false` بنفسك في `config/guardrails.yaml`.
- **وضع الموافقة `approval_mode: approve_before_submit`:** كل إرسال فعلي يتطلب موافقة بشرية صريحة وجديدة.
- **إلغاء الإرسال التلقائي (No Autopilot):** تمت إزالة أي مسار للإرسال التلقائي بالكامل من الشيفرة وملفات السياسة.
- **لا موافقات شاملة قابلة لإعادة الاستخدام:** كل رمز موافقة صالح لمرة واحدة فقط ومربوط تشفيريًا بمعرّف `job_id`، والرابط والنطاق، و`targetId`، وبصمة `resume.pdf`، و`form_state_sha256`، و`payload_sha256`. أي تعديل على حقل أو ملف يبطل الرمز فورًا.
- **تنفيذ محلي لمحاولة واحدة ومنع التكرار:** يضمن القفل الحصري `.submit.lock` (`O_EXCL` مع استعادة الأقفال الميتة)، والاستهلاك الذرّي للرمز في `submit-approvals.json`، وسجل `submission-attempt.json` عدم تنفيذ نقرات إرسال مكررة أو متزامنة.
- **عدم إعادة المحاولة تلقائيًا عند الحالات الغامضة:** حالات `submitted_confirmed` و`submitted_unconfirmed` و`submission_uncertain` تُفعّل `do_not_retry: true` وتمنع إعادة الإرسال التلقائي؛ وتتم استعادة الكتابات المتقطعة عبر `veycraft submit recover` دون إعادة الضغط على Submit.
- **دلالات الإرسال بدقة وشفافية:** يضمن التنفيذ المحلي لمحاولة واحدة ومنع التكرار عدم تكرار الإرسال من جهازك، **ولكنه لا يضمن دلالة التسليم مرة واحدة بالضبط (exactly-once) على خادم ATS الخارجي** إذا انقطعت الشبكة أو فُصل اتصال WebSocket أثناء الإرسال أو أعاد الموقع التوجيه دون رسالة تأكيد واضحة. في تلك الحالات تُصنّف النتيجة بتحفّظ كـ `submitted_unconfirmed` أو `submission_uncertain` للتحقق البشري.

---

## التوافق والقيود

### ما تم اختباره مقابل منصات ATS الخارجية
- **النطاق المتحقق منه آليًا:** تتحقق اختبارات PDF المحلية من توليد ملفات PDF الأصيلة بدون HTML أو متصفح مع تشكيل العربية والاتجاه الثنائي والروابط وترتيب القراءة؛ وتغطي اختبارات التكامل في Chrome الحقيقي التصفح، والتحقق من الرفع، وتعبئة النماذج، والقراءة الحية، والمراجعة الموحّدة، ورفض العبث بعد الموافقة، والإرسال لمرة واحدة، والتأكيد المتأخر، ورفض HTTP `200` غير المؤكد، وتحويلات `303` غير المؤكدة، ومنع التكرار أمام **نماذج ATS محلية تجريبية على `127.0.0.1`**.
- **منصات ATS الإنتاجية الخارجية:** لم يتم اختبار جميع بوابات التوظيف الخارجية الإنتاجية بشكل حي. قد تتطلب تطبيقات SPA المعقدة أو أنظمة مكافحة البوتات أو العناصر المخصصة تدخلاً يدويًا.

### الحدود التشغيلية والمخاطر المتبقية المعروفة
- **حالات التدخل اليدوي:** أي تحدّي CAPTCHA أو 2FA/MFA أو بوابة تسجيل دخول أو عنصر غير مدعوم أو إطار `iframe` خارجي يوقف الأتمتة بأمان (`manual_handoff` / `needs_review`) ويفعّل قاطع الحماية لمدة 24 ساعة عند إشارات الحظر (`logs/circuit-breaker.json`). لا يستخدم Veycraft أي إضافات تسلل أو تجاوز للتحقق البشري.
- **بوابات الحسابات المؤسسية (`Workday`, `Taleo`):** مضبوطة عمدًا على `max_per_platform: 0` (`manual_handoff`) في [`config/guardrails.yaml`](config/guardrails.yaml) لحماية حسابات المرشّح.
- **إيصالات الإطارات الخارجية أو البريد الإلكتروني فقط:** يفحص التحقق بعد الإرسال محتوى الصفحة المعروض عبر CDP؛ فإذا ظهر التأكيد داخل إطار خارجي فقط أو أُرسل عبر البريد الإلكتروني دون رسالة في الصفحة، يُصنّف بتحفظ كـ `submitted_unconfirmed` أو `submission_uncertain` حتى يؤكده المستخدم.
- **المخاطر المتبقية لصلاحيات NTFS ACL على Windows:** تستخدم الملفات الخاصة وسجلات المحاولات والموافقات والإيصالات صلاحيات POSIX `mode: 0o600` على Linux وmacOS. على نظام Windows NTFS، لا يطبّق Node.js `0o600` قوائم تحكم وصول مخصصة (`icacls`) لكل ملف، لذا يعتمد العزل على الأجهزة متعددة المستخدمين على حدود ملف تعريف مستخدم Windows إلى جانب `.gitignore` وخطافات pre-commit وفحص `pack:check`.
- **ملفات PDF الممسوحة ضوئيًا والمتابعات المحلية:** تُحجب ملفات PDF المكونة من صور فقط عن الاستيراد الصامت الفارغ (استخدم OCR محليًا أو قدّم ملفًا نصيًا بصيغة PDF/DOCX/Markdown). وأمر `veycraft followup` محلي بالكامل ولا يرسل بريدًا أو رسائل تلقائيًا.
- **حدود مركز قيادة العمل الحر (`veycraft freelance`):** يعتمد ذكاء تقييم الفرص ومخاطر العملاء وإعداد العروض حاليًا على قواعد محلية حتمية وليس على استدعاءات حية لنماذج LLM خارجية. لا تنفّذ أوامر الـ CRM تصفحًا تلقائيًا للمنصات أو إرسال عروض أو التزامات تفاوض تلقائية (إرسال أي عرض خارجي يتطلب موافقة بشرية صريحة ويلتزم بـ `dry_run: true`). وسجلات المدفوعات محصورة في التوثيق المحاسبي المحلي فقط (`bookkeeping_only: true`) دون بوابات دفع أو حفظ محافظ أو تحويلات عملات رقمية أو تحويل عملات تلقائي.
- **أساس ذكاء Gmail المهني غير المتصل (`veycraft gmail`):** يُشحن كأساس متحقق منه محليًا (التحقق من عقد `gwscli v1.0.6`، ومنقّي Unicode وHTML DOM الآمن، وتصنيف الفرص وردود أصحاب العمل، ودورة حياة `observed -> proposed -> confirmed | dismissed` في الذاكرة). يظل الحفظ الدائم لبيانات Gmail (`logs/gmail/events.json`) والنقل التلقائي إلى `logs/applications-log.json` معطّلين خلف بوابة `PRIVACY_REVIEW_GATE` بانتظار استكمال مراجعة سياسة الاحتفاظ وLimited Use من Google؛ ولا يُفعّل تسجيل دخول OAuth أو قراءة بريد حقيقي أو إرسال بيانات البريد إلى ذكاء اصطناعي خارجي (`external_ai_processing_opt_in: false`، و`gmail_mcp` مؤجل)، وتُبلغ أوامر دورة الحياة المستقلة صراحةً عن `cross_process_supported: false` طالما الحفظ معطّل.

### وكلاء البرمجة المدعومون
يعمل مع **Claude Code** و**Gemini CLI** و**OpenAI Codex CLI** و**Cursor** و**Windsurf** و**GitHub Copilot / VS Code** و**Antigravity** ومضيفي **MCP** (بالإضافة إلى Cline وRoo Code وOpenCode وAWS Kiro وJetBrains Junie وZed وGoose وAider — راجع [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md)).

---

## الاختبارات والتحقق

يُتحقق من كل إصدار محليًا وعبر GitHub Actions ([`.github/workflows/validate-repo.yml`](.github/workflows/validate-repo.yml)) على **Ubuntu وmacOS وWindows بإصدار Node.js 22**:

<div dir="ltr" align="left">

```bash
# تشغيل اختبارات الوحدات والتكامل مع Chrome الحقيقي
npm run test:unit

# تشغيل بوابة الإصدار الكاملة (فحص الصياغة، 20/20 تقييم، اختبارات الرحلات، وفحص pack:check)
npm run prepublishOnly
```

</div>

نتائج التحقق الفعلية للإصدار `v3.6.0`:
- **حزمة التقييم الحتمية:** نجاح `20/20` في الاختبار المرجعي و`20/20` في اختبار المخرجات الحية.
- **مصفوفة الاختبارات الكاملة (`eval --journeys` + `evals/*.test.mjs`):** نجاح `322/322` اختبارًا للوحدات والتكامل مع Chrome الحقيقي.
- **بوابة سلامة المستودع (`node scripts/verify-repo-integrity.mjs`):** فحص `381` ملفًا دون أي ملاحظات (`0` findings).
- **فحوصات CI عبر الأنظمة (`validate-repo.yml`):** نجاح `validate` و`cli-smoke` على `ubuntu-latest` و`macos-latest` و`windows-latest` (بما في ذلك اختبارات `init` و`doctor` و`eval` و`mcp` في مجلدات معزولة).
- **سلامة الحزمة (`npm run pack:check`):** `329` ملفًا، `0` تبعيات تشغيل، `0` تبعيات تطوير، و`0` ملفات خاصة.

---

## بنية المستودع

<div dir="ltr" align="left">

```text
veycraft/
├── bin/          # Zero-dependency CLI, PDF engine, CDP ops, state machine, submission & receipt engines, MCP & UI servers
├── skills/       # 63 Markdown playbooks (47 core/meta + 16 platform/ATS playbooks) + REGISTRY.md
├── config/       # Default safety guardrails (guardrails.yaml: dry_run: true) and invariants.txt
├── schemas/      # JSON schemas for resume data, ledger, runs, profile plans, and receipts
├── templates/    # Single-column semantic ATS resume and cover-letter templates
├── ui/           # Loopback-only 127.0.0.1 Mission Control UI (zero external requests)
├── evals/        # Deterministic 20-assertion eval harness, synthetic fixtures, and node:test suites
├── docs/         # Architecture, execution safety, compatibility, skill catalog, and command guides
├── mcp/          # Native 11-tool read-only MCP setup guides and templates
├── scripts/      # Inspectable cross-OS installers (install.sh, install.ps1)
└── assets/       # Public demo GIF and proof-card assets
```

</div>

---

## الأمان والخصوصية

- **صفر تبعيات في سلسلة التوريد:** يفرض `package.json` بقاء `"dependencies": {}` و`"devDependencies": {}`.
- **حدود خصوصية محلية أولاً:** مجلدات `context/*` (عدا `*.example`) و`logs/` و`tracker/` و`*.pdf` و`workspace/.chrome-profile/` و`browser-profile/` و`.env` محجوبة في `.gitignore` وبخطاف `.git/hooks/pre-commit` ومستبعدة من حزم npm (`npm run pack:check`).
- **الحماية من حقن الأوامر وSSRF:** تُنقّى أوصاف الوظائف الخارجية من محارف Unicode/BiDi الخفية وتُعامل كبيانات غير موثوقة؛ ويفحص `feed-scan` وCDP عناوين IP المحلولة ضد النطاقات الداخلية (`SEC-01`)؛ وتغلق محلات ZIP/DOCX ومسارات العمل بأمان عند الخطأ (`SEC-03`/`SEC-04`).
- **التوقيع والأصل الرقمي:** جميع الإصدارات الرسمية موقّعة بمفتاح `@redasalem` وتُنشر على npm عبر GitHub OIDC Trusted Publishing مع Sigstore SLSA Provenance. لاحظ أن مزوّد نموذج الذكاء الاصطناعي في محرّرك يعالج المحادثات وفق سياسته الخاصة؛ استخدم نموذجًا محليًا إذا تطلب عملك خصوصية كاملة دون اتصال.

راجع [`SECURITY.md`](SECURITY.md) للإبلاغ عن الثغرات و[`docs/execution-safety.md`](docs/execution-safety.md) لتفاصيل حدود الحماية.

---

## المساهمة

نرحّب بالمساهمات — راجع [`CONTRIBUTING.md`](CONTRIBUTING.md) و[`ACCEPTANCE.md`](ACCEPTANCE.md) و[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). يجب أن تلتزم كل طلبات الدمج (PRs) بـ:
- **صفر تبعيات npm** (`dependencies: {}`, `devDependencies: {}`, Node.js `>= 22.0.0`).
- **صفر إرسال تلقائي (No Autopilot) وموافقة بشرية إلزامية لكل طلب قبل الإرسال.**
- **نجاح كامل الاختبارات المحلية** (`npm run test:unit` و`npm run prepublishOnly`).

---

## الوثائق والروابط

- **الحزمة والإصدارات:** [npm (`veycraft@3.6.0`)](https://www.npmjs.com/package/veycraft) · [Glama MCP (`Grade A`)](https://glama.ai/mcp/servers/redasalem/veycraft) · [الإصدار `v3.6.0`](https://github.com/redasalem/veycraft/releases/tag/v3.6.0) · [جميع الإصدارات](https://github.com/redasalem/veycraft/releases) · [سجل التغييرات](CHANGELOG.md)
- **الأدلة:** [`AGENTS.md`](AGENTS.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/FREELANCE_MISSION_CONTROL.md`](docs/FREELANCE_MISSION_CONTROL.md) · [`docs/execution-safety.md`](docs/execution-safety.md) · [`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md) · [`docs/chat-commands.md`](docs/chat-commands.md) · [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) · [`docs/AGENT_QUEUE_PLAYBOOK.md`](docs/AGENT_QUEUE_PLAYBOOK.md) · [`mcp/README.md`](mcp/README.md) · [`PLATFORMS.md`](PLATFORMS.md)
- **الدعم والبلاغات:** [مشكلات GitHub](https://github.com/redasalem/veycraft/issues) · [المعاينة التفاعلية](https://redasalem.github.io/veycraft/) · [`HIRED.md`](HIRED.md)

## الرخصة والأصل

مرخّص تحت رخصة [MIT](LICENSE) — Copyright (c) 2026 Reda Salem (`@redasalem`). راجع [`NOTICE`](NOTICE) و[`AUTHORS.md`](AUTHORS.md) و[`PROVENANCE.json`](PROVENANCE.json).

مستلهم من أنماط مفتوحة المصدر من [`career-ops-hq/career-ops`](https://github.com/career-ops-hq/career-ops) و[`obra/superpowers`](https://github.com/obra/superpowers) و[`anthropics/skills`](https://github.com/anthropics/skills) / [`agentskills.io`](https://agentskills.io/).

</div>
