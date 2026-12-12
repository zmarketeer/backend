# حالة العمل على ZMarketeer

آخر تحديث: 11 ديسمبر 2026، 04:45 (القاهرة)

الملف ده بيتحدّث كل ما حاجة تخلص. القسم الأول هو اللي شغال عليه فعلاً دلوقتي، مش خطة.

## 1. شغال عليه دلوقتي

### محفظة المؤثر
- المحفظة بتتقرأ من دفتر التسوية، مفيش رصيد مخزّن في مكان تاني.
- الجزء الأول، الـ API (خلص على فرع `wallet`، PR #246، مستني الدمج): قراءة المحفظة من دفتر التسوية، وطلبات السحب، وموافقة الأدمن ورفضه، والحد الأدنى كمفتاح في إعدادات المنصة، ومن غير رسوم سحب.
  - المسارات: `GET /v1/influencer/wallet`، و`POST`/`GET /v1/influencer/wallet/withdrawals`، و`GET /v1/admin/withdrawals` و`/:id`، و`POST /v1/admin/withdrawals/:id/approve|reject|fail`. العقد كامل في وصف PR #246 لأن التطبيق والكونسول الاتنين بيبنوا عليه.
  - المحفظة بترجع عملة واحدة لكل صف: المتاح، والمستحق اللي لسه ما بقاش قابل للسحب، والمستحق على حملة البراند ما دفعش فيها، والمدفوع. مفيش جمع بين عملتين.
  - إثبات: 20 اختبار في `test/wallet.spec.ts`، وtypecheck وlint نضاف، والدفتر والدفعات والـ openapi والبذرة والـ audit والإشعارات خضراء على الفرع.
- قرار في الشغل: صف التسوية بيتدفع بالجزء. عمود `paid_amount` على `settlements`، وPAID معناها مدفوع بالكامل، والجدول بيرفض صف PAID من غير مبلغ مسجّل، وإجماليات الدفتر بقت تجيب الباقي (payable) والمدفوع فعلاً (paid). السبب إن طلب السحب مش لازم يقع على حدود صف: من غير كده يا إما بندفع أكتر من المطلوب يا إما بنخترع رصيد تاني جانب الدفتر.
- قرار في الشغل: الحد الأدنى رقم واحد في إعدادات المنصة (`wallet.minimumWithdrawal`، افتراضي 500)، بيتقارن بمبلغ الطلب في عملته. (مفتوح: حد لكل عملة معناه جدول أسعار لكل عملة، وده قرار لوحده مش افتراضي.)
- الجزء التاني، الكونسول: قايمة طلبات السحب ومفتاح الحد الأدنى. (مستني)
- الجزء التالت، تطبيق المؤثر: شاشة المحفظة. (مستني)
- مواصفات أحمد: التحويل البنكي أو InstaPay أو المحفظة. مفيش رسوم سحب لأن العمولة على إيداع البراند. كل طلب مستني الأدمن اللي بيعمل التحويل بنفسه. الحد الأدنى بيتحدد من الكونسول.

- فترة الضمان بقت إعداد للمنصة: جدول `guarantee_periods` بسجل بيضاف بس (`effective_from`, `hours`)، و`GET` و`PUT /v1/admin/guarantee-period` للأدمن، والبذرة 72 ساعة. الساعات اللي بتتحسب لصف هي اللي كانت سارية وقت نهاية حملته، مش اللي سارية دلوقتي، فتغيير الإعداد ما بيجمّدش فلوس كانت متاحة وما بيفكّش فلوس بدري.
- الحبس على قراءة المحفظة: صف PAYABLE بيتحبس لو الحملة لسه ما خلصتش أو لسه جوه مدة الضمان، وبوابتين لازم يعدّوا: البراند دفع، والحملة خلصت زائد الساعات. الحملة اللي مالهاش تاريخ نهاية ما بتتحلش أبداً. بيتحسب على القراءة، مفيش job. الحملة اللي خلصت في 6 ديسمبر بتتحل، واللي بتخلص 20 ديسمبر بتفضل محبوسة لحد 24 ديسمبر.
- قراءة الحركات: `GET /v1/influencer/wallet/transactions` بالايداعات (صفوف PAYABLE وPAID وبنفس رقم الفاتورة) وطلبات السحب بأي حالة، بمبالغ بإشارة، وأحدث الأول، ومن غير جمع بين عملتين.
- قراءة الفواتير: `GET /v1/influencer/wallet/invoices` لصفوف PAYABLE وPAID بس، ورقم الفاتورة مشتق من الصف: `INV-<سنة اتفاق السعر بتوقيت القاهرة>-<آخر 10 خانات من معرّف الصف>`. مش متسلسل، لأن التسلسل محتاج عدّاد على مستوى المنصة وبيخلق صف مشترك بين صفوف مش مترابطة، والمشتق ثابت ومعرّفه معاه فيتقرا لوحده.
- الوجهات المحفوظة: `GET /v1/influencer/wallet/destinations` بتتقرا من طلبات السحب نفسها، من غير جدول جديد، والموافق عليها والمفتوحة بس، ومقنّعة للعرض.
- المحبوس اتضاف كمان في تفاصيل طلب السحب عند الأدمن جنب الستة أرقام اللي كانوا معتمدين.
- حالة الإثبات: الكود مدموج على main (ce78c67 و976d47a و7b382fe وf783d4d) والحاوية الشغالة لسه على 976d47a، فالحبس مش مثبت على البرودكشن. مسار الدفع الحقيقي (إيصال مرفوع، تقديم، موافقة أدمن) اتجرب كامل على حملة «إطلاق القهوة - الرياض» ورجّع كل صف بعدها.
- شاشة السحب كشاشة لوحدها في التطبيق، بجملة 3 أيام عمل ومن غير وعد بوقت وصول. (على مسار التطبيق)

### الباك اند
- دفعة الفلوس 2: عكس الدفعة، وصف الإصدار عند إغلاق الحملة، وتصحيح إجماليات الدفتر. مكتوبة على فرع money وفي انتظار الـ CI.
- مسار عكس الدفعة: `POST /v1/admin/settlements/:id/reverse` بسبب مكتوب. الصف المدفوع ما بيتعدلش ولا بيتمسح: بيتكتب صف جديد بحالة PAYABLE عليه `reversalOfId` بالمبلغ والأساس نفسه، والسبب في سطر الـ audit. المدفوع بينزل بمقدار العكس، والمُلتزم ما بيتحركش، والعكس بيتدفع تاني عادي، وصف العكس ما بيتلغيش. صف واحد بيتعكس مرة واحدة (فهرس فريد جزئي).
- صف الإصدار عند إغلاق الحملة: جدول `campaign_releases`، صف واحد لكل حملة، بيتكتب جوه نفس الترنزكشن اللي بيقفل الحملة، من مسار البراند ومن مسار الأدمن، وعند الإغلاق COMPLETED وعند الإلغاء CANCELED. الصف بيقول مين اللي قفلها وبأي باب (`closedPath`: BRAND_COMPLETED أو ADMIN_COMPLETED أو BRAND_CANCELED أو ADMIN_CANCELED)، وبيقول كمان مبلغ ACCRUED اللي اتحبس وقت الإغلاق (`accruedAtClose`) عشان الحساب يتطابق على الشاشة. الحساب: المُسوّى = PAYABLE + PAID، والفايدة على المُسوّى بنسبة الدفعة المحفوظة، وفرق الفايدة + الميزانية غير المستخدمة = المُصدر. كل الأرقام من صف الدفعة، فتعديل ميزانية الحملة بعد الدفع ما بيحركش حاجة. حملة ما دفعتش مفيش لها صف إصدار. ودفعة قديمة من غير ميزانية محفوظة بيتكتب لها CAMPAIGN_RELEASE_SKIPPED بجملة بتقول السبب: المبلغ المدفوع ما ينفعش يتقسم لميزانية وفايدة من غير تخمين، ومفيش حاجة اتصدرت.
- إعادة فتح حملة مقفولة: مفيش مسار ليها أصلاً، الجدول في state.ts بيخلي COMPLETED وCANCELED نهائيين. وصف الإصدار بيتكتب مرة واحدة، والفهرس الفريد بيمنع صف تاني، وما بيتعدلش أبداً. لو اتضاف مسار إعادة فتح بعدين، لازم يرفض وهو فيه صف إصدار.
- إجماليات الدفتر بقت بتفرّق بين الصف الأصلي وصف العكس: المُلتزم على الأصلي بس، والمدفوع بينزل بالصفوف المعكوسة، وصف العكس بيزوّد المطلوب دفعه. وحماية سقف الميزانية عند الاستحقاق بقت ما بتحسبش صفوف العكس.
- بعدها حراسة الميزانية عند الإرسال والقبول، وخطة قراءة محفظة المؤثر، وخطة حالة التنشيط.
- دفعة قراءات الكونسول (خمس تغييرات في ديبلوي واحد): رقم تليفون الفرع، وتفاصيل البراند، وفلتر القطاع في قايمة البراندات، وفلتر نوع المحتوى والمنصة في قايمة المؤثرين، والبلد والمنصات على صف طلب التوثيق. تفاصيل الفرع وجدول العمل ومواعيد الزيارة كانوا خلصوا في PR #230، والناقص بس اللي في الدفعة دي.
- عمود الميزانية على دفعة الحملة اتضاف (PR #240)، وصف الإصدار هو اللي هيستخدمه.

### البورتال والابلكيشنز
- شاشة محادثة المؤثر، ونقاط دخول من كارت الدعوة وكارت التغطية بمرجع الحملة.
- شاشة الإشعارات: رقم على عنوان المجموعة، ومسح countAr على الشاشة كلها. (مستني)
- تعارض مرجع الحملة ba481d46: الكونسول بيعرض حملة على المحادثة، وفلتر البراند ?campaignId= بيرجع فاضي لنفس الحملة. (مفتوح)
- شاشة الإشعارات الكاملة، ثم walk على إنشاء حساب جديد.

### الكونسول
- شاشات الفروع: القائمة ثم التفاصيل، بجدول العمل ومواعيد الزيارة.
- ملاحظة على شاشة المؤسسة في الكونسول: سطر تأكيد الإيقاف لونه أخضر تحت شارة حمراء، والأخضر بيتقري نجاح والإيقاف مش نجاح للعميل اللي حساباته وقفت. يتظبط مع أول باتش كونسول، مش ديبلوي لوحده.
- متابعة في دفعة الكونسول الجاية: `src/lib/api-types.ts` اللي بيطلع من `pnpm sync:api` متأخر عن آخر إصدار للباك اند، ويتولّد من جديد مع أول باتش كونسول بدل ما يفضل يتأخر.

### المحادثات
- تمرير مرجع الحملة من الكروت، وعنوان «فريق المنصة» لمحادثة المنصة.

### قاعدة الديبلوي
- حكم على ديبلوي ما يقولش حاجة عن الشاشة قبل ما يذكر الدايجست المنشور ودايجست الكونتينر الشغال. والـ :latest بيتنشر من تشغيل الفرع الرئيسي بس.

### السكرابر (DataScraper)
- المواصفات وصلت من أحمد (3 رسائل). قرار المخطط: توسيع الجداول الموجودة بدل ما يتعمل مجموعة موازية بالأسماء اللي في المواصفات. influencer_accounts هي influencer_social_accounts، وmetric_snapshots هي influencer_metric_snapshots، وbrand_snapshots هي brand_social_snapshots، وcoverages بتاخد الأعمدة الناقصة.
- جدول يومي جديد بس مفتاحه التغطية مش الحملة، لأن الفرق اليومي اللي طلبه لكل تسليم، وجدول الحملة ما يقدرش يجاوب عليه. campaign_daily_metrics بيفضل زي ما هو.
- الأعمدة الناقصة المعلنة: coverages فيها views وlikes وcomments بس، ومحتاجة archived_snapshot وis_deleted_on_platform وdeleted_detected_at وmedia_archive_status وplatform_post_id وباقي أرقام الـ DTO. influencer_accounts محتاجة following وعدد المنشورات وbio وشارة التوثيق وظهور الحساب ومتوسط المشاهدات.
- لسه ما بدأش السكافولد: مستني إثبات المحفظة يخلص الأول.

## 2. مستني قرار منك
1. الحملات الشغالة على مؤثر متوقف: تكمل ولا تقف؟ سألت الساعة 16:15.
2. صفوف ACCRUED وقت الإغلاق بتتساب زي ما هي وبرة المُسوّى، وبتقلل الميزانية غير المستخدمة، والمبلغ المحبوس مكتوب في صف الإصدار. والإصدار بيتكتب عند COMPLETED وعند CANCELED. وصف العكس ما بيتلغيش. التلاتة اتأكدوا.
3. باسورد صاحب Nile Home مرفوض: أعمل reset من الكونسول، ولا تبعتلي الباسورد الحالي؟
4. الحساب البنكي للمنصة فاضي، اسم البنك واسم الحساب وIBAN. أي حملة مش هتكون قابلة للدفع قبل ما يتملى، وده الحاجة الوحيدة بين المنتج وأول دفعة حقيقية. المسار: كونسول ← الإعدادات ← بطاقة الفواتير، بتتحفظ في `PUT /v1/admin/settings/billing`، والتلاتة لازم يكونوا مليانين، وأي واحدة فاضية بتخلي صفحة الدفع عند البراند تقول إن الحساب مش متظبط. مفيش قيم مؤقتة بتتحط هنا.
5. دومين test.hizidan.com: تحويل catch-all على صندوقي أنا، عشان أتحقق من إيميلات الحسابات التجريبية.
6. البروفايل المسجل باسمك (Ahmed Zidan) كحساب مؤثر: نسيبه ولا نشيله؟
7. Google Cloud credentials لمحرك YouTube.
8. حملة «افتتاح الفرع» التجريبية فيها اتفاقيات بـ١٠٢٠٠٠ جنيه على ميزانية ٧٠٠٠٠: نرفع ميزانيتها في الـ seed ولا نقلل عدد الاتفاقيات؟
9. باب تسجيل الزيارة من المنصة: دلوقتي الطريقة الوحيدة لتسجيل زيارة هي جلسة براند مع كود الزيارة. مشرف المنصة ما يقدرش يسجل زيارة بدل الفرع، ولا يصلح سكان فشل، ولا يساعد فرع مفيش فيه حد. دي ميزة بسطر audit، وقرارها لك.
10. شريط «تحديد» الجماعي على شاشة اكتشاف المؤثرين: موجود في الرسم ومش مبني. قرارك.
11. مربعات أيقونات الإشعارات: موجودة في الرسم ومش مبنية. قرارك.
12. محرر جدول العمل والخريطة ومواعيد الزيارة اللي اتشالوا من مسار إضافة الفرع: ده قرار هندسي من غير تعليمات منك مسجلة. قرارك لو عايزهم يرجعوا.
13. مؤثر اتوقف وبعدين رجع: الاتفاقيات اللي اتعملت وهو متوقف تتحسب له بأثر رجعي ولا لأ؟ دلوقتي مش بتتحسب، ومفيش سجل للفترات المتوقفة نقيس عليه، فالسؤال مفتوح ومش هنختار بدالك.
14. ضريبة لكل دولة (countries.tax_rate_bp): بيتعدل لكل دولة على /matrix، بيتكتب بالنسبة المئوية وبيتخزن بنقاط الأساس، وبيرجع null لو محدش حطّه. مفيش حاجة بتقراه لحد الآن لأن الكونسول مفيش فيه شاشة فواتير، والتصميم المستلم مفيش فيه فريم فاتورة؛ الكلمة الضريبية الوحيدة في التصميم هي «الرقم الضريبي» على فريم تفاصيل المؤسسة. ولما تتعمل شاشة فواتير، هتقرا سعر ضريبة الدولة بتاعة الفاتورة نفسها، والدولة اللي مفيش لها سعر هتقول كده بالكلام بدل ما تطبع صفر.

## 3. متوقف على شغل تاني
- شاشات العملاء في الكونسول: مستنية مسارات الباك اند.
- محفظة المؤثر والرصيد المتاح: الـ API على فرع `wallet` (PR #246) في انتظار الدمج؛ الباقي على ربط التطبيق والكونسول.
- OTP وربط حسابات التواصل: مستنيين الباك اند.
- تفاصيل الفرع في الكونسول: مستنية قراءات الأدمن للفروع.
- إثبات أرقام التغطية: كل البيانات في القاعدة تجريبية ومفيش حد حقيقي هيدخل، فمش مستنيين زيارة حد. هنعمله بنفسنا على حملة «QA إشعارات» بعد دفعة الفلوس: حجز زيارة، check-in، تغطية برابط منشور حقيقي، موافقة، وتسجيل الأرقام.

## 4. خلص
- مهلة الغياب بقت إعداد: مفتاح visits وفيه noShowGraceHours، والافتراضي صفر يعني نفس السلوك الحالي بالحرف، زيارة محجوزة بتبقى غياب لما يوم فرعها يخلص ومش قبل كده. القيمة بتتقرا وقت كل عملية: الشاشات بتقراها وقت الرسم، والعامل بيقراها وقت كل مسحة كل ساعة. الاختبار بيحجز زيارة امبارح ويشوف مسحة بـ 48 ساعة بتسيبها محجوزة، ومسحة بالصفر بتحوّلها غياب.
- عناوين الأسطح التلاتة بقت إعداد في الكونسول: مفتاح urls وفيه webApp وmobileApp وadminApp، والرسالة اللي فيها رابط بتقرا العنوان لحظة الكتابة. متغير البيئة بيكسب لو كان متسجّل فعلًا (مش القيمة الافتراضية)، وده طريق الرجوع لو قيمة في الكونسول قفلت الكونسول نفسه. الاختبار بيغيّر العنوان لعنوان تجريبي ويتأكد إن رسالة المؤثرة مشيت عليه، وبعدين يحط متغير بيئة ويتأكد إنه غلبه.
- نافذة دفتر الإشعارات بقت إعداد: مفتاح notifications وفيه retentionDays (90) وnewest (100). بتتقرا وقت بناء الصفحة، فالاختبار بيضيّقها ليوم ويشوف صف قديم اختفى، وبعدين يوسّعها لـ 30 يوم ويرجع. الخدمة اللي العامل بيعملها بإيده مالهاش قارئ إعدادات، فبترجع للقيم الافتراضية.
- تصحيح للي اتقال في جرد الثوابت: «قاعدة الـ 24 ساعة للتأخير» مش 24 ساعة. القاعدة الحقيقية إن الزيارة بتتأخر لما يومها يخلص بتوقيت فرعها (endOfDayInZone)، والـ 24 ساعة كانت بس احتياطي لما الدولة مالهاش توقيت. اللي ينفع يبقى إعداد هو مهلة بعد نهاية اليوم قبل ما تتحوّل لغياب، وهي دلوقتي صفر ومفيش مفتاح ليها.
- حدود الملفات بقت إعداد في الكونسول: مفتاح uploads وفيه maxUploadMb (25) وchatAttachmentMaxMb (50)، وكل واحد بين 1 و500 ميجا. الرقم بيتقرا وقت الرفع نفسه مش وقت التشغيل، والرسالة اللي بترفض بتقول الرقم الحالي. الحد الأقصى في جسم الطلب بقى سقف المخطط (500 ميجا) مش الحد الحالي، عشان رفع حد في الكونسول مايتصادمش مع حارس مثبت وقت بناء المسار. رفع ملف كبير عند البراند بيرجّع 413 زي الأول، والمرفق في المحادثة بيرجّع 400 زي الأول، فمفيش عميل بيتغير تحت رجليه. الاختبار بيخفّض الحد لـ 2 ميجا ويشوف الرفض بالرقم الجديد، وبعدين يرفعه لـ 30 ويقبل ملف 26 ميجا.
- صلاحية رابط إعادة تعيين كلمة المرور بقت إعداد في الكونسول بدل ثابت في الكود: مفتاح auth وفيه passwordResetMinutes، بين 5 و1440 دقيقة، والبداية 30. الرقم بيتقرا لحظة إنشاء الرابط مش وقت تشغيل العملية، فالرابط الجديد بياخد القيمة الجديدة في نفس اللحظة. الرسالة بتقول الرقم نصًّا من نفس القيمة، وقراءة الرابط (reset-password/check) بترجّع resetMinutes مع كل حالة، والرد على طلب الاستعادة (202) بيرجّعه كمان، عشان شاشتين البورتال والتطبيق مايقولوش مدة من عندهم. الاختبار بيغيّر الإعداد لـ 7 ولـ 45 وبيتأكد إن الرسالة والانتهاء بيتغيّروا مع بعض.
- قراءة المنظمة في الكونسول بقت فيها الحقول التجارية اللي الشاشة بترسمها: السجل التجاري (عمود مخزّن، null لحد ما حد يكتبه)، ومدير الحساب (مرجع لحساب موظف، مش اسم مكتوب، وnull يعني محدش مسؤول)، وإجمالي الصرف (محسوب من صفوف التسوية، صف لكل عملة، مش رقم واحد لأن المنصة مابتحوّلش عملات، وVOID مش صرف)، ونمو العلامة حول الحملات (محسوب من لقطات قبل/بعد، وnull لحد ما حملة تبقى عندها اللقطتين). الهجرة 0050. PATCH /v1/admin/organizations/:id بقى بياخد الحقلين المخزّنين مع بعض، وكل حقل اختياري، وبيرفض مدير حساب مش موجود، وبيسجّل التغيير في سجل النشاط بالقيم قبل وبعد.
- تصحيح: budget في صف الحملة عند الأدمن بقى nullable في المخطط، لأن الحملة ممكن تكون من غير ميزانية، والكونسول بيقول «لا ميزانية محددة» بدل جملة فشل القراءة.
- المجمّع بقى متوصّل وشغال: SocialModule اتسجّل في AppModule (كان مكتوب ومش متسجّل، فمفيش جمع بيانات في البرودكشن)، ومفاتيح المنصات بقت في جدول social_grants (صف لكل حساب، التوكنز برة صف الحساب عشان التوكن بتموت على ساعتها)، ومسحة يومية social-sweep في العامل بتقرا كل حساب عنده تصريح وتكتب قراءته في metric_snapshots ليومه (upsert، فإعادة التشغيل بتصحّح اليوم مش بتضيف نقطة) وتحدّث متابعين الحساب وصورته. الفشل بيتسجّل بالكود والسبب ومش بيوقف المسحة، والمنصة اللي مالهاش محوّل بتتسمّى UNSUPPORTED بدل ما ترمي استثناء.
- المحوّلات كلها بتتبني من مكان واحد createAdapters() يستخدمه الموديول والعامل، فإضافة منصة لسه ملف محوّل وسطر واحد. الاختبار بيشتغل على منصة مالهاش ذكر في أي ملف في src.
- لسه مفتوح: بركة المفاتيح (حصص وcooldown) ومحوّل OCR، والتصريح نفسه (OAuth) مالوش مسار بيكتب في social_grants لحد دلوقتي.
- قراءة طلب السحب للأدمن بقى فيها held جنب الستة حقول المعتمدة، عشان الأدمن يشوف ليه payable أكبر من available من غير ما يحتاج تقرير خطأ.
- حركة المحفظة كقائمة واحدة (GET /v1/influencer/wallet/transactions): الإيداعات وطلبات السحب مع بعض، الأحدث الأول، المبلغ بإشارة (إيداع موجب وطلب سالب)، من غير جمع بين العملات، ورقم الفاتورة في صف الإيداع هو نفسه اللي قراءة الفواتير بتديه. السطر اللي لسه ماوصلش PAYABLE مش موجود في القائمة خالص.
- الـ 72 ساعة اللي في تصميم المحفظة: اتقرر إنها حجز فلوس مش نافذة نزاع. الحجز بيتحسب من نهاية الحملة زائد المدة اللي كانت سارية وقت النهاية، مش من وقت الدفع، وبيتقرأ وقت الطلب مش بشغل مجدول. الحملة اللي مالهاش تاريخ نهاية مابتفرجش عن فلوس. حالات التسوية نفسها مفيش فيها حالة جديدة.
- المدة نفسها بقت إعداد من الكونسول: GET وPUT على /v1/admin/guarantee-period، وجنبها مين عدّلها وامتى. بتتحفظ كتاريخ إصدارات مش صف بيتعدل، فالزيادة مش بتجمّد فلوس كانت متاحة والنقص مش بيفرج عنها بدري. 72 ساعة هي قيمة البداية. قراءة المحفظة بقى فيها held جنب payable.
- فاتورة لكل سطر تسوية عند المؤثر: الرقم مشتق من الصف نفسه (INV وسنة وعشرة حروف من معرّف الصف) فمش بيتكرر ومش بيتنطّى ومش بيتغيّر، ومحتواها بيتقرا من الصف ومن حملته وقت الطلب مش متخزّن في مكان تاني: البراند، وقيمة الحملة، وعمولة المنصة عليها صفر، والصافي لها، ونسبة ضريبة الدولة من إعداد الدولة. السطور اللي اتفاقها لسه من غير تسجيل (ACCRUED) والملغية (VOID) مالهاش فاتورة. الضريبة null لو الحملة مالهاش فرع، أو فروعها في أكتر من دولة، أو الدولة من غير نسبة.
- قايمة المحافظ اتشالت من شاشة سحب المؤثرة، فالطلب بقى بيتطلب فيه رقم المحفظة بس، والقراءة مبقتش ترجّع walletProvider في الطلب ولا في قايمة الطلبات ولا في التفاصيل ولا في الوجهات المحفوظة. العمود فضل في الجدول والصفوف القديمة محتفظة بقيمتها. قيد withdrawals_destination_matches_method اتغيّر في هجرة 0049: WALLET بيتطلب فيه wallet_phone وبس، وwallet_provider بقى حر. القيد القديم كان بيرفض الطلب اللي جاي من غير مزوّد، فالطلب من الشاشة الجديدة كان هيفشل. الوجهة بقت الوسيلة والرقم، عشان نفس الرقم مايتعرضش مرتين لو اتخزن بمزوّدين مختلفين.
- طلب السحب بقى بيتحقق من الوجهة على السيرفر مش على الشاشة بس: الآيبان بيتشال منه المسافات والشرط ويتحوّل لحروف كبيرة، وبعدها الشكل (حرفين دولة ورقمين وبعدهم 11 لـ 30 حرف أو رقم)، وبعدها ISO 7064 mod-97. إنستاباي لازم يكون عنوان فيه @ واحد وعلى الجانبين حاجة، من غير مسافات. رقم المحفظة بيتحوّل للصيغة المحلية (01 وبعدها 0 أو 1 أو 2 أو 5 وثمانية أرقام) سواء اتكتب +20 أو 0020 أو 20. الترتيب: المبلغ، وبعدها حقل الوسيلة المختارة، وبعدها رفض حقل الوسيلة التانية. الرفض بيقول الغلط فين بنفس جمل الشاشة، والآيبان ورقم المحفظة بيتخزنوا في الصيغة الموحّدة.
- كل صف في حركة المحفظة بقى فيه campaignId عشان الشاشة تفتح الحملة اللي السطر جاي منها، وreleaseAt اللي هو نفس اللحظة اللي رقم held بيتحسب منها: نهاية يوم الحملة زائد المدة اللي كانت سارية وقت النهاية. الاتنين null على صف الطلب، وreleaseAt كمان null لو الحملة مالهاش تاريخ نهاية. الاختبارات بتقارن سطرين مش بتحسب اللحظة في الاختبار.
- الوجهات اللي استخدمتها قبل كده: بتتقرا من طلبات السحب بتاعتها، من غير جدول جديد، واللي بيتعرض هو الطلبات الموافق عليها والمفتوحة بس، لأن المرفوضة والفاشلة غالباً كانت المشكلة في الوجهة نفسها. الوجهة بتظهر مقنّعة للعرض (أول 4 وآخر 4 من الآيبان، أول حرف والدومين في إنستاباي، أول 4 وآخر 3 من رقم المحفظة)، والقيمة الكاملة بترجع معاها لأن مسار السحب محتاجها.
- قراءة طلب السحب في الكونسول بقت جايّة ومعاها محفظة المؤثر: صف لكل عملة ليها صفوف في دفتر التسوية، والأرقام من نفس القراءة اللي محفظتها في التطبيق بتقراها، من غير جمع بين العملات. «محجوز» بيشمل الطلب المفتوح اللي بيتشاف. لو المحفظة مش اتقرأت الحقل بيغيب والطلب بيرجع عادي. الحقل ده على قراءة الطلب بس، مش على قايمة الطلبات.
- البورتال، دفعة ليلة 10 ديسمبر على الفرع الرئيسي: عنوان التوقع في البروفايل (#228)، حد المحادثة المفتوحة إنديجو (#229)، دفتر الإشعارات مجمّع بالأيام و«تحديد الكل كمقروء» في الهيدر (#230)، وكارت الحملة الشغالة بيفتح محادثاته والقايمة بتفتح مفلترة (#231).
- قراءات الأدمن الأربعة (#245): is_active على المنظمات ورفض الدخول في تسجيل الدخول وفي الحارس، وisActive على المؤثر مشتق من users.is_active وبيتكتب من نفس المسار، وPATCH لحساب الموظف بيرفض إيقاف النفس وبيرفض إيقاف آخر مدير نشط، وGET دعوات الحملة ومعاها acceptedAt. الديبلوي اتأكد على 842f0bd: SOURCE_COMMIT و/health والهجرة 0045.
- تصحيح لبند كان مكتوب هنا بالغلط: سرّ الـ JWT في الكونتينر سليم. اللي بيترفض هو توكن بيتعمل من بيئة الـ scheduled shell، لأن سرّها مختلف عن سرّ العملية الشغالة. السرّ الصح هو اللي في /proc/1/environ.
- دفتر التسوية: الجدول والاستحقاق وسقف الميزانية وبوابة الدفع، وقراءة البراند والأدمن. PRs #236 و#237.
- تعبئة الدفتر للحملات القديمة: 58 صف اتكتبوا مرة واحدة في 10 ديسمبر، وإعادة التشغيل بتكتب صفر. PR #238.
- تجربة كتابة على دفتر تسوية تجريبي: صف اتدفع بمرجع DEMO-1 وصف اتلغى بسببه، على حملة «افتتاح الفرع» التجريبية، والقراءة من مسار البراند طلعت الإجماليات الصح.
- رفع الملفات من خلال الـ backend بدل المسار القديم في المتصفح. PR #227.
- إيقاف درجة المصداقية من الـ API ومن الكونسول والبورتال، والفئة بقت مشتقة من المتابعين والتفاعل. PR #229.
- شاشة التسوية في البورتال بتقرأ الدفتر بدل ما تجمع بنفسها. PR #213.
- فلتر الحالة في قوايم الحملات بقى مشتق من الـ state machine بدل قايمة مكتوبة بإيد، وكذلك فلتر المدفوعات ونوع المؤثر في بروفايلها. PR #239.
- إصلاح ترتيب الاكتشاف اللي كان بيرجع 400، وشيل شارة «undefined/100» من كل مكان. PRs #214 و#215.
- قراءة الفروع، وحماية seedDemo، وتوقيتات ISO، وهيدرات CSV بالعربي، وتدهور الإعدادات لكل مفتاح لوحده. PRs #230 إلى #233.
- الكونسول: شاشات الموظفين والتقارير وتفاصيل الحملة وسجل التتبع وفلاتر العملاء وتصدير CSV ومحرر القطاعات. PRs #84 إلى #97.
- إعدادات المنصة: حفظ التصنيفات وحفظ العمولة اتجربوا على البرودكشن واترجعوا لحالتهم.
- كارت «تعذّرت قراءة القيمة المحفوظة» في الإعدادات اتشاف على الشاشة في تجربة مقصودة على مفتاح features، والشكلين بتوع الملاحظة اتشافوا.
- محادثة البراند والمؤثر بتتفتح عند قبول الدعوة، وإصلاح معاينة آخر رسالة، وتمرير مرجع الحملة في مسار البورتال. PRs #218 و#216.
- تواريخ الاختبارات بقت محسوبة من تاريخ اليوم بدل تواريخ مكتوبة زي 2026-12-11، لأن الـ suite كان بيحمرّ لوحده أول ما اليوم ده يعدّي: 14 ملف في test، من غير أي تغيير في السلوك.
- ضريبة لكل دولة كإعداد: عمود countries.tax_rate_bp (نقاط أساس)، بيظهر في GET /v1/admin/countries وبيتقبل في PATCH /v1/admin/countries/:code. مفيش سعر افتراضي على مستوى المنصة، والدولة اللي محدش حطّ لها سعر بترجع null مش صفر.
- GET /v1/admin/integrations بيرجع لكل تكامل platform و configured وبس: مفيش أي قيمة للمفاتيح ولا حتى مقنّعة. configured بتبقى صح لما مفاتيح التكامل كلها موجودة في البيئة ومش فاضية.
- استحقاق المؤثر المتوقف: الاتفاق اللي بيكتمل وهو متوقف مابيكتبش صف تسوية خالص، فالميزانية تفضل للحملة، والصفوف اللي اتستحقت وهو شغال بتفضل زي ما هي. الإيقاف بيمنع استحقاق جديد ومابيمسحش دين قديم. وإيقاف مؤثر مش بيمنع نشر الحملة ولا تفعيلها ولا إرسال دعوة لها، ومفيش أي بوابة إثبات في الباك اند أصلاً.
- الكونسول: مفتاح تعطيل المؤسسة على شاشة المؤسسة، وضريبة لكل دولة بالنسبة المئوية على /matrix، وكارت التكاملات في الإعدادات، وجدول دعوات الحملة مع تاريخ القبول. PR #106 اتدمج في 58cf412.

- ترحيل إيميلات البيانات التجريبية لدومين oktomart.com: 19 صف في users.email اتغيروا بنفس الجزء المحلي، وعناوين gmail اتسابت زي ما هي (منها حساب صاحب المنصة)، وحساب y8jl05@mail.instinct.com اتساب. إثبات الدخول ما اتعملش لأن مفيش باسورد للبيانات التجريبية في أي بيئة، وما اتحطّش باسورد عشان كده.
- قاعدة النشر: الديبلوي ما بيتحسبش حاصل قبل ما يتقرا كوميت البيلد الشغال من هيدر x-build-commit على /health ويطابق الكوميت المتوقع. مرتين الليلة الريدي كانت الحاوية شغالة بيلد أقدم من اللي المصدر بيقوله، وآخرها 976d47a شغال وf783d4d في SOURCE_COMMIT.
- خط الأنابيب: مهلة صارمة على خطوة pnpm test (30 دقيقة، بعد ما اتقاست: 101 ملف اختبار بحوالي عشر ثواني للملف على رانر بنواتين، يعني حوالي 17 دقيقة، ومهلة 10 دقايق كانت بتفشّل تشغيل شغال) وعلى خطوتَي التحقق من الصورة والحاوية في النشر (15 دقيقة لكل واحدة)، وكل curl في خطوات التحقق بقى له --max-time 30. السبب إن تشغيل 48696228973 على f783d4d قعد في «Run pnpm test» من 02:26 من غير أي مخرجات، وتشغيل influencer-app 48698317290 قعد ساعتين في خطوة التحقق من إعادة نشر الحاوية، فالاتنين مامشوش لخطوة النشر والحاوية فضلت بتشتغل 976d47a.

## 5. بيانات تجريبية للمسح
- تغيير دومين الإيميلات في البيانات التجريبية، 11 ديسمبر: كل عنوان على دومين المنصة اتحوّل لـ oktomart.com بنفس الجزء المحلي، لأن البريد على oktomart.com بقى يوصل. users.email: 19 صف اتغيروا (9 من example.com، و9 من zmarketeer.com، و1 من hizidan.com). اللي ماتغيرش: dev.ahmed.zidan@gmail.com (جيميل، مالك المنصة)، و y8jl05@mail.instinct.com (حساب «Instinct QA Test Account»). team_invites.email فاضي، ومفيش أي إعداد في platform_settings فيه إيميل. الأجزاء المحلية زي ما هي، فمفيش تعارض على القيد الفريد. سجلات التدقيق والإشعارات فيها العناوين القديمة كنص تاريخي ومش بتتغير. قائمة المسح تحت بتتكلم على العناوين، فهي دلوقتي على oktomart.com.
- حملة «QA إشعارات» (Glow Lab، فرع الإسكندرية، 13 إلى 20 ديسمبر، ميزانية 1000 جنيه): 1a3e7dca-248e-48aa-b141-03458c23dbf1. اتعملت لإثبات الإشعارات، وعليها دعوة واحدة لمريم إبراهيم (influencer1) حالتها COMPLETED والتنفيذ NOT_BOOKED، وهيتعمل عليها الحجز والـ check-in في إثبات التغطية.
- نافذة زيارة مؤقتة على فرع الإسكندرية (Glow Lab) ليلة 10 ديسمبر: 22:15 إلى 23:15، يوم الخميس، 3 زوار. اتفتحت بإيد عشان إثبات التغطية يمشي من التطبيق بعد ما عدّت نوافذ النهاردة. تتشال مع باقي البيانات التجريبية. معرّفها 309d25b8-9290-43d0-9ea3-609fe538427d.
- صف تسوية ملغى على حملة «افتتاح الفرع - الإسكندرية» بمعرّف ce731205-e8f5-49a1-908e-213ff851d103، وسبب الإلغاء مكتوب بالإنجليزي «demo row» وبيظهر في جدول البراند تحت «ملغى». النص اتكتب وقت التشغيل مش من الـ seed. يتشال مع البيانات التجريبية.
- حملتا QAV وQAV2 على Glow Lab: 902b379a-2066-4ca8-8f59-8f3a4f927a82 و dbfa1399-f0a1-4719-8fc3-5376c700ee45.

## 6. قايمة شغل السكرابر (DataScraper)

مواصفات أحمد وصلت 11 ديسمبر في 3 رسائل. دي القايمة كاملة قبل أي كود، وكل بند ليه رقم يترد عليه بالرقم. كل بند مكتوب فيه: بيعمل إيه، وإيه اللي يثبت إنه شغال، ومستني إيه.

حاجات صح دلوقتي ومش محتاجة نقاش: وحدة `src/modules/social` موجودة فيها `PlatformRegistry` و`SOCIAL_ADAPTERS` و`YouTubeAdapter`، بس `SocialModule` مش متسجل في `AppModule`، فمفيش أي جمع بيانات شغال في البرودكشن. ومحول يوتيوب موجود بس مش متوصل بحاجة. والمزوّدات الوهمية لازم تفضل عاجزة عن إنها تعدّي اختبار بيدّعي إن مزوّد حقيقي شغال.

### أ. العقد والسجل
1. عقد المزوّد الموحّد: platform، strategy، priority، capabilities، وfetchProfile وfetchCoverageMetrics. الإثبات: typecheck واختبار وحدة على مزوّد وهمي بيطبّق العقد.
2. أنواع الرفض الثلاثة TRANSIENT وUNSUPPORTED وGONE كناتج مُعرّف في العقد مش استثناء. الإثبات: اختبار بيوري إن GONE مش ممكن يوصل لسلسلة الاحتياط.
3. NormalizedProfileDto بالحقول اللي في المواصفة.
4. NormalizedCoverageDto بأرقام التفاعل بس، من غير أي نص تعليقات، ومن غير ratingScore لحد ما جوجل مابس تدخل النطاق.
5. ProviderRegistryService بيرجع المزوّدين المفعّلين لـ (platform, capability) مرتبين بالأولوية.
6. قرار البنية: السجل الجديد يبني على نمط `PlatformRegistry` الموجود، مش يوازيه بسجل تاني. الاعتماد: قراري معاك.
7. اختبار الباب المفتوح: مزوّد مؤقت بيتضاف في الاختبار، والـ orchestrator بيلاقيه من غير تعديل أي ملف تاني، والاختبار بيفشل لو شلت التسجيل.

### ب. بركة المفاتيح
8. ApiKeyPoolService بواجهة acquire وrelease وcooldown.
9. سكربت Lua في Redis للاستحواذ الذري مع فحص الحصة الساعية والشهرية.
10. cooldown عند 429 ورفع المفتاح من التوزيع مؤقتاً.
11. اختبار تزامن: 50 طلب متوازي، والمستهلك من الحصة يساوي العدد المطلوب بالظبط، مفيش تجاوز.
12. اختبار 429: المفتاح بيدخل cooldown ومش بيتوزع، والتالي بياخد دوره.

### ج. الـ orchestrator وقاعدة الخطأ النهائي
13. ScraperOrchestratorService بياخد (platform, capability) ويجيب السلسلة من السجل.
14. تنفيذ السلسلة بالتسلسل مع تسجيل كل محاولة وسبب فشلها.
15. استبعاد official_oauth لما مفيش توكن صالح. القيمة تفضل في العقد زي ما المواصفة طلبت، بس مفيش مزوّد OAuth بيتبني دلوقتي، والقاعدة بتتكتب وتتختبر بمزوّد وهمي.
16. قاعدة GONE: بتوقف السلسلة وبتكتب حالة الحذف، ومفيش مزوّد تاني بيتسأل.
17. اختبارين بمزوّدين وهميين: واحد بيرجع TRANSIENT فيروح للتالي وينجح، وواحد بيرجع GONE فالسلسلة تقف ومفيش نداء تاني.

### د. المعالجات الثلاثة
18. طابور profile-sync ومعالجه.
19. طابور coverage-sync ومعالجه.
20. طابور media-archive ومعالجه.
21. جدولة البروفايل كل 15 يوم.
22. جدولة التغطية المتدرجة: كل 4 ساعات أول 24، يومي من 2 لـ 7، كل 7 أيام من 8 لـ 30، وبعد 30 بتقف.
23. jobId ثابت لكل طابور عشان مفيش سحب مكرر.
24. فشل الأرشفة ما بيفشّلش قراءة الأرقام.
25. لقطات قبل وبعد للبراند عند ACTIVE وعند COMPLETED.

### هـ. الأرشفة وكشف الحذف
26. تحميل الميديا وتخزينها على R2 بمسار coverages/{campaignId}/{coverageId}/media.
27. archived_snapshot بالنص والهاشتاجات والمنشن والروابط والميديا والأوقات.
28. عدم الكتابة فوق اللقطة بعد ARCHIVED.
29. media_archive_status بثلاث حالات وإعادة محاولة مستقلة عن قراءة الأرقام.
30. 404 المؤكد بيتحول GONE، و429 و5xx بيفضلوا TRANSIENT.
31. DELETED_BY_INFLUENCER: الأعلام الثلاثة، والميديا واللقطة بتفضل، والجدولة بتقف.
32. حدث coverage.deleted_by_influencer للبراند والأدمن.

### و. ترحيل المخطط
33. influencer_accounts ياخد following وعدد المنشورات وbio وشارة التوثيق وظهور الحساب ومتوسط المشاهدات.
34. metric_snapshots ياخد الناقص بدل جدول تاني.
35. coverages ياخد archived_snapshot وis_deleted_on_platform وdeleted_detected_at وmedia_archive_status وplatform_post_id وأرقام الـ DTO.
36. جدول يومي جديد مفتاحه التغطية، وcampaign_daily_metrics يفضل زي ما هو.
37. brand_snapshots ياخد لقطات قبل وبعد. الترحيل كله في ملف واحد مع تحديث الـ journal واختبار ترحيل تزايدي.

### ز. الموكات والاختبارات
38. مزوّدات وهمية بتشتغل بـ SCRAPER_USE_MOCKS.
39. قاعدة إن الموك ما يقدرش يعدّي اختبار بيدّعي إن مزوّد حقيقي شغال، مع اختبار بيثبت الفصل.
40. اختبار حساب الفرق اليومي.
41. اختبار عدم الكتابة فوق اللقطة.
42. اختبار إن الحذف بيوقف الجدولة ويسيب الأرشيف.

### ردود أحمد على المحجوب، 11 ديسمبر 05:03
- OAuth لـ Meta مفيش في السكرابر خالص. هيعمله بعدين لتسجيل الدخول بحساب ميتا، وده ميزة تانية. القيمة official_oauth بتفضل في العقد عشان إضافتها بعدين تبقى كلاس جديد وتسجيل، بس مفيش مزوّد إنستجرام ولا فيسبوك OAuth بيتبني دلوقتي. البنود اللي كانت موجودة بس لتمرين المسار ده بتتأجل مش بتتشال.
- قارئ سكرين شوت الستوري API متوافق مع OpenAI. عندهم OmniRouter قدام أكتر من مزوّد، فالشكل هو base URL ومفتاح API واسم موديل، كلها إعدادات مش كود. اسم الموديل يبقى إعداد لأنه هيتغير. العنوان واسم الموديل مش أسرار وهيتبعتوا في الشات، والمفتاح بييجي بلينك خزنة مش في الشات، فمفيش حاجة تتبني على إن المفتاح في متغير بيئة بيتلصق.
- حسابات RapidAPI وApify جاية وهيشيرها، والمفاتيح بنفس الطريق. فالبنود 8 إلى 12 و17 محجوبة بس الحجب مؤقت، والشغل اللي قبلها مش محجوب.
- جوجل مابس برة النطاق دلوقتي: مفيش مزوّد، ولا أعمدة تقييم، ولا مكان في طابور. ولو العقد محتاج قايمة منصات، القيمة بتتشال لحد ما تبقى حقيقية.

نتيجة على القايمة: أول مزوّد حقيقي هيتكتب على العقد هو مزوّد RapidAPI، فالبند 7 (اختبار المزوّد المؤقت) بقى الحاجة الوحيدة بيننا وبين أول تنفيذ حقيقي، وأولويته بتعلى مش بتقل.

43. مزوّد OCR بصورة OpenAI-compatible: base URL ومفتاح من الخزنة واسم موديل كإعداد. الإثبات: اختبار بمزوّد وهمي، ومكالمة واحدة على الأقل برد حقيقي لما المفتاح يوصل.

## The demo carried no campaign kinds
- Every campaign the seed wrote had `types: []`, so the portal's kind chips had nothing to draw on any
  card. The field was returned and the portal's mapping was right; the seed simply never wrote a kind.
- The plans now carry the kinds their briefs describe, from the enum: branch visits for إطلاق القهوة and
  افتتاح الفرع, published posts for the other six. Written into `campaign_types` beside each campaign.
- The live demo was backfilled for the three Glow Lab campaigns Main named (افتتاح الفرع - الإسكندرية and
  QA إشعارات as BRANCH_VISIT, إطلاق سيروم Glow Lab - الإسكندرية as POST_PUBLISH). The six others -
  Nile Home, Qahwa House, QAV, QAV2 - still carry none; say the word and they get the same treatment.

## CI builds the architecture the host actually runs
- The deployed host is aarch64 (the api container reports `arm64 linux`), but every build produced
  `linux/amd64,linux/arm64` on main and `linux/amd64` alone on a pull request: the amd64 half was built,
  pushed and never selected, and a PR proved a build for the architecture that never runs.
- Both are now `linux/arm64`. Measured before the change: main 845cc6d's image job took 19m00s for two
  platforms against 2m43s for one on the same runner with the same cache.
## The campaign's queued selection is drawn as the cards the picker shows
- `GET /v1/brand/campaigns/:id/invitees` returned only `{ influencerId, branchId, displayName }`, so the
  portal's picker had ids and a name where it draws a card. It now selects discovery's own projection
  (`influencerCardColumns`) plus the band, computed by the same `bandForFollowers` discovery uses, so a
  person looks the same on both screens and there is no second version of a card.
- The selection ceiling was 200 and the invitation ceiling 100. Both are 100 now: a brand cannot build a
  selection it could not send.
- The reject route's OpenAPI line said the note was optional while its pipe requires it. The line is
  fixed, not the schema: the runtime was already right.
## What a campaign costs, and what the payment record holds
- The money is the agreed price of every invitation that reached an agreement - an approved counter-offer
  wins, otherwise the campaign's offer, the settlement book's own rule reused rather than restated.
- The service fee is the platform's `billing.feeRateBp` **on that agreed cost**, never on the brief's
  budget: charging a percentage of a plan would bill for money nobody agreed to. `computeCost()` is the
  one place that arithmetic lives, and the payment row stores the three figures separately -
  `influencer_cost`, `service_fee`, `vat_amount` - with `amount` as the total transferred.
- VAT is a column and a line in the breakdown, and its rate is **not decided**: it is null on every row
  until the platform settles what VAT is. A zero would read as a rate of nothing, which is a different
  claim from "not applied yet".
- A payment is refused while no influencer has agreed a price, in a sentence that says so: there is
  nothing to pay until the cost is real.

## The money rule, settled (أحمد، 12 ديسمبر 05:22)
```
influencerCost = مجموع الأسعار المتفق عليها على كل دعوة وصلت لاتفاق
serviceFee     = feeRate × influencerCost
vatAmount      = vatRate × (influencerCost + serviceFee)
total          = influencerCost + serviceFee + vatAmount
```
- الـ VAT على الكوست + الدمغة، مش على الكوست لوحده. مثال أحمد: كوست 10,000، دمغة 10%، ضريبة 14% = 12,540.
- الـ feeRate والـ vatRate بيتحلّوا من **دولة فروع الحملة** (مش منظمة البراند ولا المدينة): `campaigns.service.ts`
  `resolveCurrency` بيرفض حملة على أكتر من دولة، فكل فروع الحملة على نفس الدولة. `rates.ts` بيعمل الحل،
  وبيرفض بدل ما يختار لو الفروع اختلفت. مسار تعديل الفرع كمان بيعدّي على نفس الرفض
  (`assertCountryMoveKeepsCampaignsWhole`).
- الـ fee بيرجع للـ `billing.feeRateBp` العام لو الدولة مالهاش سعر، فالـ fallback مش صفر. الـ VAT مالوش fallback:
  لكل دولة rate + سويتش `vat_enabled`، والدولة اللي السويتش بتاعها مفتوح من غير rate بترجع null مش صفر.
- الأرقام الثلاثة بتتخزن على صف الدفعة مع `fee_rate_bp` و`vat_rate_bp`، فتغيير سعر دولة بعدين مبيغيّرش
  اللي اتحسب للبراند.
- `vatBase()` هي الدالة الوحيدة اللي فيها القاعدة، فأي تغيير فيها بيغيّر الحساب كله من مكان واحد.

## The console can read a campaign's payment
- `GET /v1/admin/campaigns/:id/payment` answers `{ campaignId, campaignStatus, payment }`, where payment is
  the existing detail shape (amount, feeAmount, currency, reference, receiptKey, status, submittedAt,
  reviewedAt, and who submitted and reviewed it) or null.
- Null, not a 404 and not an empty list: a 404 is also what a wrong campaign id returns, so "not paid"
  and "no such campaign" would look the same. A missing campaign is still a 404.
- The console links to the receipt with the payment id, which the detail already carries.
## The push-delivery screen reads as a working feature
- The screen had one row and it was a failure: a token posted through the API on 9 December, refused by
  FCM as an invalid argument and revoked within a second. The row and the revoked token were deleted
  from production, because test residue that makes a working feature look broken is noise.
- The seed now writes one accepted delivery per platform (ANDROID and IOS) with tokens that carry the
  TEST marker and cannot reach a device, so the screen reads as what it is instead of as an outage.
  Nothing is sent: these rows are the record of a send, not a send.
- The demo push rows are behind `demoPush`, on by default and off in the tests that count deliveries:
  a seeded row is for the screen, not for a test that starts from an empty table.
## The key pool (collectors slice 2)
- `social_key_usage` (one row per key per window) and `social_key_cooldowns` (migration 0052). The row is
  the quota: a rolled-over window is a row nobody has written to, so there is no counter to reset.
- `ScrapingKeyPool.acquire()` leases a key with room on both ceilings in one statement that adds to the
  hour and the month together, so two collectors asking at once cannot both take the last unit. Keys are
  tried least-used first; a key the provider refused rests for its Retry-After or a minute.
- `ScraperClient` is the only place a key is spent: on a 429 it rests that key and finishes the read on
  the next one, and a pool with nothing left reports NO_KEY rather than blaming the platform.
- The pool is keyed by provider, never by platform: two platforms behind one provider share one
  allowance, so a new platform is still one adapter and nothing else. 13 tests in `test/key-pool.spec.ts`.

## How a change reaches production, and which commit is actually serving

- The chain has three steps and a queue in the middle:
  1. **Merge to main.** Nothing is live yet. A merge only moves the branch.
  2. **CI builds and pushes the image.** The `image` job in `deploy.yml` builds `linux/arm64` and pushes
     `ghcr.io/zmarketeer/backend:latest` plus a `sha-` tag. Only a successful build makes a new image exist.
  3. **Coolify pulls and restarts.** The Coolify app does **not** build anything: its deploy log says
     `No services to build` and it runs `docker compose pull` for the prebuilt image, then recreates the
     api and worker containers. So "merge and deploy" is really "merge, wait for CI to build and push, then
     redeploy", and deploying before the image exists only restarts the previous image.
- **Which commit is serving, and how to prove it.** `BUILD_COMMIT` is what is running: it is baked into the
  image as a build argument and read inside the container with `printenv BUILD_COMMIT`. `SOURCE_COMMIT` is
  **not** the image: it is the commit Coolify checked out to read the compose file, so it can read newer than
  the code that is actually executing. The deployment record's `commit` field is the same checkout, not the
  image either. The public proof is `x-build-commit` on `GET /health`.
- Read the deploy as: `x-build-commit` (or `BUILD_COMMIT` in the container) must equal the commit you meant
  to ship. If it does not, the image for that commit does not exist yet and the deploy has restarted the
  old one. On 2026-12-12 a deploy of `554c1af` finished "successfully" while serving `d982ee2`, because the
  `554c1af` image had not been built.
- The image build uses no cache. BuildKit's `gha` cache backend needs
  `results-receiver.actions.githubusercontent.com`, which the self-hosted runner cannot resolve reliably; a
  build that cannot reach it stalls until the job deadline and the image is never pushed. A slower build
  that always finishes beats a fast one that fails half the time.
- **The deploy host is a single point of failure, and it needs a manual start after a reboot.** On
  2026-12-12 a power cut took the machine down; it came back by itself, but Colima and the Coolify
  containers did not, so every deploy was dead for 82 minutes (08:25 to 10:05) while production itself
  stayed up. How to tell it is this and not the app: `console.hizidan.com` answers 502 (Cloudflare) and
  every other name on that origin answers 502 too, while `api.oktomart.com/health` returns 200. Nothing
  on the application side explains that combination. The recovery is on the host - start Colima, then the
  stopped Coolify containers - and Ahmed has since configured Colima to start at boot; that is configured
  but not yet proven, and the first real reboot is the test.

## An influencer suspended mid-campaign: an assumption, not an answer
- Whether an influencer suspended while campaigns are running keeps accruing dues has never been answered. The
  code takes the conservative reading, and this is recorded as a stated assumption Ahmed can overturn rather than
  as a decision:
  - Nothing accrues while she is suspended: an agreement completed during a suspension writes no settlement row.
  - Dues run from reactivation forward. Agreements completed during the suspension are not back-accrued, because
    there is no suspension history to date a period from, and a back-accrual would have to guess which part of a
    period she was suspended in.
  - Rows accrued before the suspension are left exactly as they are: a suspension stops new dues, it does not erase
    money already owed.
- If the wanted rule is back-accrual, it needs a suspension history table first - a period with a start and an end
  per person - and that table does not exist.
