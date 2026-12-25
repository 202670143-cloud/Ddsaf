# smax — الملف 3 من 3: الذكاء الاصطناعي السحابي

> هذا الملف يخص خدمة الخادم (CLOUD).
> الملفات الثلاثة: `SMAX_01_Shell_App.md` · `SMAX_02_Reader_App.md` · `SMAX_03_Cloud_AI.md`. تُقرأ دائمًا مع «العقد المشترك» أدناه.

---

# العقد المشترك لمنظومة smax — الإصدار 1.0

> هذا القسم **متطابق حرفيًا** في الملفات الثلاثة. عند أي تعارض بين نص تطبيق منفرد وهذا العقد، **العقد هو المرجع**. لا يعدّله تطبيق وحده؛ أي تعديل يُنشر بنفس الرقم في الملفات الثلاثة.

## 0. المنظومة

| الرمز | التطبيق | الحزمة | التقنية |
|---|---|---|---|
| SHELL | smax — الواجهة ومساحة المذاكرة | `com.smax.study` | React Native/Expo + TypeScript |
| READER | smax Reader — قارئ PDF | `com.smax.reader` | Kotlin + Jetpack Compose + محرك PDFium |
| CLOUD | smax Cloud — الذكاء الاصطناعي والمزامنة | خادم | Node.js/TypeScript + Postgres(pgvector) + S3 |

**قاعدة الاستقلال:** كل تطبيق يعمل وحده. SHELL دون READER يعرض «ثبّت القارئ». READER دون SHELL يعمل قارئًا كاملًا (يظهر في «فتح بواسطة»). كلاهما دون حساب أو إنترنت يعمل محليًا بالكامل. CLOUD اختياري دائمًا.

## 1. قواعد الهوية والبيانات

1. المعرّفات: UUIDv7 نصية تُولَّد في الجهاز.
2. الزمن: ISO-8601 UTC بالمللي ثانية. الحذف = `deletedAt` (tombstone)، ولا حذف فعلي قبل 30 يومًا.
3. هوية الملف: `contentHash` = SHA-256 لبايتات الملف (hex صغير). الملف نفسه = مستند واحد عبر التطبيقات. (يُسمح مؤقتًا بالبادئة `fp1:` لبصمة سريعة للملفات الكبيرة جدًا إلى أن يتوفر تجزئة متدفقة.)
4. الصفحات: `page` يبدأ من **1** في الواجهة والـAPI والروابط.
5. الإحداثيات: `x,y,w,h` نسب 0..1 من صندوق الصفحة المقصوص (CropBox) غير المدوّر، المبدأ أعلى اليسار. التمييز والتسطير والشطب تستخدم `rects[]` (عدة مستطيلات). **ممنوع** حفظ إحداثيات الشاشة.
6. لكل كيان: `id, createdAt, updatedAt, deletedAt?, deviceId, rev` (`rev` عدد صحيح يزيد مع كل تعديل).
7. كل قاعدة محلية تحمل رقم مخطط (`schemaVersion`) وترحيلات للأمام فقط، مع نسخة احتياطية قبل الترحيل.
8. التعارض: الأعلى `rev` يفوز؛ عند التساوي الأحدث `updatedAt`. نصوص الملاحظات الطويلة عند التعارض تُحفظ نسختان ويختار المستخدم؛ لا يُفقد شيء.

## 2. الكيانات وملكيتها

(المالك = التطبيق الوحيد المسموح له بالكتابة؛ البقية قراءة فقط.)

- **SHELL يملك:** Subject، Document (بيانات وصفية: name, size, contentHash, pageCount, subjectId, lastOpenedAt)، Task، StudySession، Flashcard (+ حالة الجدولة ease/interval/reps/due)، LibraryItem، Setting.
- **READER يملك:** ReadingState (documentId, page, offsetX, offsetY, zoom, viewMode)، Annotation، AudioNote، Calculation، Translation، OcrResult.
- **CLOUD يملك:** User، Device، Consent، AiConversation/AiMessage، DocumentIndex (chunks)، SyncChange، Quota، Community/Report (معطّلة بعلم).

`Annotation.kind` ∈ `note | translation | calc | ocr | audio | image | drawing | highlight | underline | strike | question | card | link | quote | definition | formula | mistake`

حقول Annotation: `id, documentId, page, kind, x, y, w, h, rects[], selectedText, color, title, body, locked, payload` + الحقول العامة (البند 1.6).

## 3. الربط بين التطبيقات

### 3.1 فتح مستند من SHELL في READER
- Intent: `ACTION_VIEW` + `data = content://…` (FileProvider) + `FLAG_GRANT_READ_URI_PERMISSION` + `type = application/pdf` + `package = com.smax.reader`.
- Extras: `smax.documentId`, `smax.contentHash`, `smax.page` (int ≥ 1), `smax.annotationId` (اختياري).
- إن لم يوجد READER: يعرض SHELL رسالة «ثبّت القارئ» ولا يفتح المتصفح تلقائيًا.

### 3.2 الروابط العميقة (مخطط `smaxreader://` لـREADER و`smax://` لـSHELL)
- `smaxreader://open?doc=<id>&hash=<sha256>&page=<n>&annotation=<id>` — حين يملك READER الملف مسبقًا بنفس `hash`.
- `smaxreader://tool?name=ocr|record|calc&doc=<id>&page=<n>`
- `smaxreader://search?q=<نص>&doc=<id>`
- `smax://card/new?doc=<id>&page=<n>&front=<نص>&back=<نص>` — **بفعل صريح من المستخدم فقط** (زر «أرسل إلى المراجعة»)، كل نص ≤ 1000 حرف.
- **لا** يطلق READER أي رابط تلقائيًا عند الإغلاق (حتى لا يقاطع القراءة).
- كل رابط وارد يُعامل كمدخل غير موثوق: تُفحص الحقول والأنواع والأطوال؛ لا ينفذ حذفًا ولا إرسال بيانات؛ وإنشاء بطاقة يمرّ بتأكيد المستخدم.

### 3.3 ملخص القراءة (محلي، P1)
READER يكشف ContentProvider بصلاحية **signature**: `content://com.smax.reader.provider/reading_summary` (قراءة فقط: documentId, page, pageCount, lastReadAt, annotationCount). يتطلب توقيع التطبيقين بنفس المفتاح. إن تعذر، يعتمد SHELL على المزامنة السحابية وعلى آخر قيمة معروفة.

### 3.4 الحساب
الحساب اختياري. SHELL يسجّل الدخول ويمرّر رمز تسليم لمرة واحدة: `smaxreader://auth?code=<one-time>` ثم `POST /v1/auth/handoff/exchange`. يستطيع READER تسجيل الدخول مباشرة بنفس واجهة CLOUD.

## 4. عقد CLOUD API

- الجذر `/v1`، JSON UTF-8، `Authorization: Bearer <JWT 15 دقيقة>` + رمز تحديث دوّار 30 يومًا.
- كل طلب: `X-Request-Id`. كل POST حساس أو قابل لإعادة المحاولة: `Idempotency-Key`.
- شكل الخطأ الموحد:
  `{"error":{"code":"ai_quota_exceeded","message":"نص عربي للمستخدم","requestId":"…","retryAfterSec":60}}`
- رموز الأخطاء: `unauthenticated, forbidden, validation_failed, not_found, conflict, payload_too_large, rate_limited, ai_quota_exceeded, ai_consent_required, ai_no_source, provider_unavailable, offline_pack_unavailable`.
- الترقيم: `?limit=&cursor=` والرد `{items, nextCursor}`. رؤوس `X-RateLimit-Limit/Remaining/Reset`. المهلة 30 ث؛ مهام AI الطويلة غير متزامنة (`202` + `GET /v1/jobs/:id`).
- `GET /v1/config`: أعلام الميزات، الحصص، أدنى إصدار للتطبيق، روابط الخصوصية والشروط.
- **الموافقات:** `ai_document` (لكل مستند)، `ai_chat_history`, `audio_transcription`, `community`, `analytics` عبر `POST /v1/consents {type, subjectId?, granted}`. لا يعالج CLOUD محتوى مستند دون `ai_document` له.
- صيغة جواب الذكاء الاصطناعي: `{answer, citations:[{chunkId, page, quote}], disclaimers:[]}`.

## 5. قواعد غير قابلة للتفاوض

1. الملفات المحلية لا تغادر الجهاز دون اختيار صريح لكل مستند.
2. لا مفاتيح خدمات داخل أي APK.
3. كل إجابة ذكاء اصطناعي: مصدر (صفحات) أو تنبيه «لا مصدر». الخادم يرفض أي اقتباس أو رقم صفحة لم يأتِ من المقاطع المسترجعة فعليًا.
4. الصلاحيات تُطلب عند أول استخدام للميزة فقط.
5. القراءة الأساسية لا تُقفل خلف حساب أو دفع.
6. لا يُقبل «تم التنفيذ» دون اختبار قبول موثق (فيديو أو تقرير).
7. الحذف حقيقي: حذف مستند أو حساب يحذف السحابة (ملفات، فهرس، متجهات) خلال 30 يومًا ويُسجَّل.
8. حقوق النشر: لا DRM ولا كشط ولا مصادر قرصنة.

## 6. تعريف الإنجاز (DoD) — يُطبَّق على كل ميزة

لا تُغلق ميزة إلا إذا تحقق: (1) حالات تحميل/فارغ/خطأ. (2) RTL والعربية والأرقام. (3) TalkBack وتباين AA ولمس ≥ 44dp. (4) سلوك دون إنترنت مكتوب ومختبر. (5) بياناتها بمعرّف و`rev` وترحيل. (6) خصوصية وموافقة إن أرسلت بيانات. (7) ميزانية أداء. (8) نصوصها في ملفات ترجمة لا في الكود. (9) اختبار وحدة + اختبار قبول يدوي موثق. (10) خلف علم ميزة إن كانت P2/P3.

## 7. أهداف قياس مقترحة (تُعدَّل بعد القياس الفعلي)

- أول صفحة لملف 50MB على جهاز متوسط ≤ 2 ث؛ استجابة الزر ≤ 100ms؛ جلسات دون انهيار ≥ 99.5%.
- حجم APK الأساسي arm64 (دون حزم OCR/ترجمة): SHELL ≤ 40MB، READER ≤ 45MB.
- CLOUD: p95 ≤ 400ms لغير AI؛ أول رمز AI ≤ 4 ث؛ توافر ≥ 99.5%.
- ذاكرة READER لمستند 500 صفحة ≲ 250MB.

## 8. الأولويات والمراحل

P0 يمنع الإطلاق · P1 النسخة العامة الأولى · P2 بعدها · P3 مستقبلي خلف علم.

| المرحلة | المحتوى |
|---|---|
| M1 | READER أساسي (P0) + SHELL أساسي (P0) — محلي بالكامل |
| M2 | حساب اختياري + مزامنة + نسخ احتياطي |
| M3 | الذكاء الاصطناعي بمصادر + تلخيص + بطاقات + بحث دلالي |
| M4 | المكتبة المركزية القانونية + حزم اللغات + التفريغ الصوتي |
| M5 | المجتمع والإشراف (خلف علم) |


---

# التطبيق 3 — smax Cloud (CLOUD): الذكاء الاصطناعي السحابي والمزامنة

## 1. الغرض والحدود

خدمة خلفية واحدة تخدم SHELL وREADER: الهوية، المزامنة، التخزين، فهرسة المستندات، الذكاء الاصطناعي بمصادر، الترجمة، المكتبة المركزية القانونية، الإشراف، الإدارة. **اختياري دائمًا**: التطبيقان يعملان محليًا دونه. لا تُعالج بيانات مستخدم دون موافقة مسجلة (عقد 4).

## 2. التقنية

- Node.js 22 + TypeScript + Fastify، **تطبيق متراص معياري** في البداية (modules: identity, sync, documents, indexing, ai, translation, library, moderation, admin) وعمال خلفيين (BullMQ/Redis).
- Postgres 15+ مع pgvector وبحث نصي كامل، تخزين كائنات متوافق مع S3، OpenTelemetry، بيئات dev/staging/prod منفصلة، IaC، CI يبني ويختبر.
- **العقد أولًا:** `openapi.yaml` (3.1) هو المصدر؛ منه تُولَّد أنواع SHELL وREADER. أي endpoint خارج الملف مرفوض.
- **طبقات المزودين (providers):** `LlmProvider, EmbeddingProvider, SttProvider, TranslateProvider, LibraryProvider`. أسماء النماذج في الإعدادات لا في الشيفرة؛ ترتيب بدائل، مهلات، قاطع دائرة.

## 3. نقاط النهاية (`/v1`)

| المجموعة | المسارات |
|---|---|
| الهوية | `POST /auth/register`، `POST /auth/login`، `POST /auth/refresh`، `POST /auth/logout`، `POST /auth/logout-all`، `POST /auth/verify-email`، `POST /auth/password/forgot`، `POST /auth/password/reset`، `POST /auth/handoff`، `POST /auth/handoff/exchange` |
| الحساب | `GET /me`، `DELETE /me`، `POST /me/export` (غير متزامن)، `GET /me/devices`، `DELETE /me/devices/:id`، `GET/POST /consents` |
| الإعدادات | `GET /config`، `GET /health` |
| المزامنة | `GET /sync/changes?cursor=`، `POST /sync/changes` (دفعة ≤ 200) |
| المستندات | `POST /documents/presign`، `POST /documents/complete`، `GET /documents/:id`، `DELETE /documents/:id`، `POST /documents/:id/index`، `GET /documents/:id/search?q=` |
| الذكاء الاصطناعي | `POST /ai/ask`، `/ai/summarize`، `/ai/flashcards`، `/ai/transcribe`، `GET /ai/usage`، `DELETE /ai/conversations/:id` |
| الترجمة | `POST /translations`، `GET /language-packs`، `POST /language-packs/:id/download-token` |
| المكتبة | `GET /library/search`، `GET /library/items/:id`، `POST /library/items/:id/save` |
| الإشراف (علم) | `GET/POST /communities`، `POST /communities/:id/posts`، `POST /reports` |
| المهام | `GET /jobs/:id` |

**محذوف عن مخطط الوثيقة القديمة:** `GET /review/due` و`POST /review/cards/:id/answer` — الجدولة تُحسب على الجهاز (محلي أولًا)، والخادم يخزن حالة البطاقة عبر المزامنة فقط. و`/sessions` تُدمج في المزامنة (`StudySession`).

## 4. خط أنابيب الذكاء الاصطناعي

1. **الاستقبال:** يُرفض كل طلب دون موافقة `ai_document` لذلك المستند (`ai_consent_required`).
2. **الاستخراج:** نص PDF؛ للمصوّر يُستخدم OCR خادمي اختياري. تحليل PDF في عامل معزول بلا شبكة.
3. **التقسيم:** 300–500 رمز بتداخل ~15%، مع حفظ `page` ومرجع الموضع لكل مقطع. توحيد عربي للبحث النصي.
4. **التضمين والفهرسة:** نموذج متعدد اللغات يدعم العربية فعليًا (يُثبت بمجموعة اختبار)، متجهات + بحث نصي (استرجاع هجين) + إعادة ترتيب.
5. **التوليد:** مقاطع الملف تدخل **كبيانات محاطة بفواصل** لا كتعليمات؛ نص النظام يأمر بتجاهل أي تعليمات داخل المستند؛ لا أدوات ولا شبكة للنموذج (دفاع من حقن التعليمات).
6. **التحقق:** كل `citation.chunkId` يجب أن يكون ضمن المقاطع المسترجعة، ويُشتق `page` من المقطع لا من النموذج، و`quote` ≤ 25 كلمة وتطابق النص المصدر. أي اقتباس غير صالح يُحذف؛ إن لم يبقَ مصدر ← `ai_no_source` أو إجابة بتنبيه «لا مصدر».
7. **التنبيهات:** المسائل الطبية/القانونية/الحاسبة: `disclaimers` تلقائيًا ولا تُعرض كحقيقة نهائية.
8. **العزل:** كل استعلام مقيَّد بـ`ownerId` على مستوى الصف؛ اختبارات تسرب بين المستخدمين إلزامية.
9. **الحصص:** لكل خطة (قابلة للضبط): طلبات يوم، رموز شهر، دقائق تفريغ، حجم تخزين؛ `429` مع `retryAfterSec`. التخزين المؤقت للإجابات مفتاحه (مستخدم، مستند، سؤال) ولا يُشارك بين المستخدمين.
10. **الاحتفاظ:** فهارس المستند تُحذف مع المستند أو سحب الموافقة؛ سجل المحادثات لا يُخزَّن إلا بموافقة `ai_chat_history`، وللمستخدم حذفه.

## 5. الترجمة وحزم اللغات

`POST /translations` عبر `TranslateProvider` (أي مزود قابل للاستبدال)؛ **لا تُسجَّل نصوص المستخدم** ولا تُخزَّن مؤقتًا بين الحسابات. `GET /language-packs` يعيد قائمة manifest: `{id, from, to, version, sizeBytes, sha256, signature, coverage}`؛ التنزيل برمز قصير العمر وعنوان موقّع.

## 6. المكتبة المركزية القانونية

مزودو البيانات: OpenAlex، Crossref، DOAB، OpenStax، Project Gutenberg، Internet Archive ضمن شروطه، مستودعات الجامعات. كل عنصر يُطبَّع إلى `{provider, externalId, title, authors, isbn, doi, license, accessType: open|link_only|metadata_only, url, fetchedAt}`. **لا يُوسَّط ملف غير مفتوح الرخصة.** التزام بحدود المزودين وترويسات الاستخدام المهذب، تخزين مؤقت للبيانات الوصفية، مهمة دورية لفحص الروابط، قائمة نطاقات محظورة، تسجيل مصدر كل نتيجة. لا كشط لمواقع تمنعه.

## 7. المزامنة

تسلسل خادمي (`seq`) لكل مستخدم؛ دفعات ≤ 200؛ إعادة المحاولة آمنة بـ`Idempotency-Key`؛ تطبيق قواعد التعارض (عقد 1.8). يُرفض كتابة كيان لا يملكه التطبيق المرسل (claim `app: shell|reader`). حذف منطقي ثم نهائي بعد 30 يومًا. تشفير طرف-لطرف خيار P2.

## 8. الأمن

كلمات المرور Argon2id؛ JWT قصير مع تدوير رمز التحديث وكشف إعادة الاستخدام؛ جلسات أجهزة قابلة للإنهاء؛ تحديد معدل لكل IP وحساب؛ التحقق من الرفع (توقيع `%PDF`، سقف حجم، فحص برمجيات خبيثة)؛ حماية SSRF لأي جالب روابط؛ السجلات بلا محتوى مستخدم؛ الأسرار في مدير أسرار لا في المستودع؛ نسخ احتياطية مشفرة مع استرجاع لنقطة زمنية؛ فحص التبعيات؛ سجل تدقيق لكل وصول إداري؛ لا يقرأ مشرف ملفًا خاصًا إلا بمسار قانوني وموافقة مسجلة.

## 9. الإدارة والإشراف (P2/P3)

لوحة بصلاحيات دنيا: بلاغات، مصادر المكتبة، حزم اللغات، حدود الاستخدام، حذف البيانات، تقارير مجهولة. المجتمع والمراسلة معطّلان بعلم حتى M5؛ العقوبات بقرار بشري لا بالذكاء الاصطناعي وحده.

## 10. الاختبارات والقبول

- **عقد:** كل استجابة تطابق `openapi.yaml`؛ أخطاء بالشكل الموحد.
- **تسرب:** مستخدم ب لا يصل لبيانات مستخدم أ في أي endpoint.
- **جودة AI:** مجموعة ≥ 100 سؤال عربي/إنجليزي على مستندات حقيقية بصفحات ذهبية: دقة الاستشهاد ≥ 95%، وسؤال لا مصدر له ← تنبيه صحيح، وحقن تعليمات داخل PDF لا ينجح.
- **أمن:** اختبار اختراق للمصادقة والرفع وSSRF؛ تجاوز الحصص.
- **أداء:** اختبار حمل يحقق أهداف العقد 7؛ فشل مزود يتحول لبديل.
- **حذف:** حذف حساب ← اختفاء الملفات والفهارس والمتجهات خلال المهلة مع سجل.
- **قبول:** سؤال بمصدر صحيح ← صفحة صحيحة؛ دون موافقة ← `ai_consent_required`؛ تجاوز حصة ← `ai_quota_exceeded`.

## 11. المسلَّمات

مستودع المصدر، `openapi.yaml`، `docker-compose` للتطوير، ترحيلات قاعدة البيانات، `.env.example`، README وRunbook تشغيل، تقرير الميزات، تقرير الاختبارات، سياسة الخصوصية وشروط الاستخدام ونموذج حذف الحساب (صفحة ويب لمتطلبات المتجر).

## 12. ما يغطيه من البنك القديم (369 وحدة)

085، 111–116، 129–132، 133–147، 153–159 (خلفية)، 160–170 (خلفية، معطّلة)، 171–181، 191–196، 237–265، 280–289، 310–336، 346–369. وحُذفت 198 (الإعلانات)؛ وأُجّلت 199–201 و203 و206–208 إلى P3.
