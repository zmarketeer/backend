import type { CmsPageDocument } from '../../db/schema/cms.js';
import type {
  CmsContactChannelInput,
  CmsLocale,
  CmsNavigationInput,
  CmsSiteSettingsInput,
  PageKey,
} from './cms.schemas.js';

/**
 * Baseline website copy extracted verbatim from website/content/*.ts, Navbar.tsx, and Footer.tsx.
 * Seeded as initial published content so enabling the CMS changes no visible text on first deploy.
 * Contact page defaults intentionally exclude channels (managed in cms_contact_channels).
 */
export const DEFAULT_CMS_PAGES: Record<PageKey, Record<CmsLocale, CmsPageDocument>> = {
  "home": {
    "ar": {
      "metaTitle": "ZMarketeer — منصة إدارة حملات المؤثرين للمعلنين والوكالات",
      "metaDescription": "أطلق وأدر وتتبع حملات المؤثرين عبر عدة فروع والمدن بتدفقات عمل مهيكلة، وعائد استثمار مقاس، وعمولة موحدة عند التعاقد فقط.",
      "content": {
        "hero": {
          "badge": "منصة إدارة حملات المؤثرين للمعلنين والوكالات",
          "title": "وظّف مؤثرين حقيقيين.. وتابع كل تغطية وأثرها بالأرقام",
          "subtitle": "أدِر علاماتك التجارية وفروعك، فلتر المؤثرين الموثقين بدقة، واحتفظ بأرشيف دائم لكل ستوري وريلز مع تقارير أداء شفافة.",
          "primaryCta": "أطلق حملتك الآن",
          "secondaryCta": "احجز جلسة تعريفية",
          "trustNote": "بدون اشتراكات شهرية — عمولة ثابتة لكل مؤثر يتم توظيفه فقط، مع ضمان كامل للمستحقات.",
          "filterPills": {
            "verified": "موثوق (مرخّص)",
            "engagement": "تفاعل > 4.5%",
            "city": "الرياض",
            "niche": "فود بلوجر"
          },
          "dashboard": {
            "brandInitial": "س",
            "campaignTitle": "حملة افتتاح فرع العليا — الرياض",
            "campaignMeta": "12 مؤثراً موظفاً · 4 فروع نشطة",
            "activeBadge": "حملة نشطة",
            "kpis": [
              {
                "label": "إجمالي الوصول",
                "value": "482,900"
              },
              {
                "label": "التغطيات المؤرشفة",
                "value": "38 / 40"
              },
              {
                "label": "معدل التفاعل",
                "value": "5.4%",
                "highlight": true
              }
            ],
            "tableHeaders": {
              "creator": "المؤثر",
              "platform": "المنصة",
              "status": "حالة التغطية"
            },
            "rows": [
              {
                "initial": "س",
                "name": "سارة القحطاني",
                "meta": "موثوق · 185K",
                "platform": "Instagram",
                "status": "معتمدة",
                "avatarClass": "bg-primary-container text-on-primary-container",
                "statusClass": "bg-success-container text-on-success-container"
              },
              {
                "initial": "ف",
                "name": "فيصل الحربي",
                "meta": "موثوق · 310K",
                "platform": "TikTok",
                "status": "قيد المراجعة",
                "avatarClass": "bg-secondary-container text-on-secondary-container",
                "statusClass": "bg-primary-container text-on-primary-container"
              }
            ],
            "impactLabel": "الأثر خلال 15 يوماً",
            "impactDelta": "+18.4% نمو المتابعين",
            "storyArchived": "تمت أرشفة الستوري دائماً",
            "branchConfirmed": "تأكيد زيارة الفرع (QR)"
          }
        },
        "platformsStrip": {
          "ariaLabel": "المنصات المدعومة",
          "lead": "تكامل مباشر وأرشفة عبر 6 منصات:"
        },
        "features": {
          "heading": "لماذا ZMarketeer؟",
          "subtitle": "أدوات تنفيذية مصممة لفرق التسويق والوكالات التي تقيس كل ريال وكل تغطية بالنتائج الفعلية.",
          "filterCard": {
            "title": "بحث وفلاتر متقدمة من 8 محاور",
            "description": "ركّب شروط البحث المنطقية بدقة للوصول إلى المؤثرين المرخصين ذوي التفاعل الحقيقي في مدينتك المستهدفة.",
            "engagementLabel": "نسبة التفاعل",
            "greaterThan": "أكبر من",
            "cityLabel": "المدينة",
            "equals": "يساوي",
            "cityAll": "الرياض / جدة",
            "cityRiyadh": "الرياض",
            "cityJeddah": "جدة",
            "cityCycleTitle": "انقر لتبديل فلتر المدينة",
            "licenseLabel": "لديه ترخيص إعلاني",
            "creators": [
              {
                "id": "noura",
                "initial": "ن",
                "name": "نورة الدوسري",
                "subtitle": "أسلوب حياة ومطاعم · الرياض",
                "city": "riyadh",
                "engagement": "6.2% تفاعل",
                "followers": "240K متابع",
                "badgeClass": "bg-primary-container text-on-primary-container"
              },
              {
                "id": "abdullah",
                "initial": "ع",
                "name": "عبدالله الشهري",
                "subtitle": "تقنية ومراجعات · جدة",
                "city": "jeddah",
                "engagement": "5.1% تفاعل",
                "followers": "415K متابع",
                "badgeClass": "bg-secondary-container text-on-secondary-container"
              }
            ]
          },
          "workspaceCard": {
            "title": "مساحة عمل لكل علامة تجارية وفروعها",
            "description": "افصل بين علاماتك التجارية وجدول زيارات كل فرع مع توثيق الحضور عبر QR.",
            "scheduleLabel": "مواعيد الزيارة",
            "qrAriaLabel": "رمز تحقق QR للزيارة",
            "workspaces": [
              {
                "initial": "س",
                "name": "محمصة سُلاف — 4 فروع",
                "branch": "فرع التحلية — الرياض",
                "schedule": "الخميس 8:00 م · بطاقة دخول"
              },
              {
                "initial": "ن",
                "name": "مطاعم نجد — 6 فروع",
                "branch": "فرع حطين — الرياض",
                "schedule": "الجمعة 7:30 م · بطاقة دخول"
              }
            ]
          },
          "archiveCard": {
            "title": "أرشفة دائمة لكل تغطية.. حتى لو حُذفت",
            "description": "لا تفقد أي ستوري بعد 24 ساعة. تُحفظ كل التغطيات بجودتها الأصلية للمراجعة والاعتماد."
          },
          "impactCard": {
            "title": "تقارير حملات تقيس الأثر الحقيقي",
            "description": "اربط كل تغطية بنمو متابعي علامتك التجارية، نقرات الموقع، واستخدام أكواد الخصم بدقة.",
            "followersLabel": "متابعو البراند قبل وبعد الحملة",
            "clicksLabel": "نقرات التتبع للموقع",
            "clicksValue": "3,840 نقرة",
            "promoLabel": "استخدام كود الخصم",
            "promoValue": "412 طلب",
            "chartLabel": "التفاعلات اليومية للحملة (آخر 14 يوماً)",
            "chartPeak": "ذروة اليوم 9: 6,420 تفاعل"
          }
        },
        "workflow": {
          "heading": "كيف نضمن حق المعلن والمؤثر؟",
          "subtitle": "مسار عمل واضح من 4 خطوات يحفظ جودة التنفيذ للمعلن ويضمن مستحقات المؤثر تلقائياً.",
          "exploreLink": "استعرض تفاصيل الخطوات ➔",
          "steps": [
            {
              "num": "1",
              "title": "اختر مؤثريك بدقة",
              "description": "تصفية حسب المنصة، الترخيص الإعلاني، والموقع الجغرافي.",
              "active": false
            },
            {
              "num": "2",
              "title": "أطلق الحملة أو حجز الزيارة",
              "description": "جدولة فروعك وتفعيل باركود الزيارة لكل مؤثر.",
              "active": false
            },
            {
              "num": "3",
              "title": "راجع التغطيات المؤرشفة",
              "description": "اعتماد مباشر أو طلب تعديل مع توضيح الأسباب.",
              "active": false
            },
            {
              "num": "4",
              "title": "صرف مضمون وتقرير متكامل",
              "description": "تحويل مستحقات المؤثر تلقائياً فور اعتماد التغطية.",
              "active": true
            }
          ],
          "transparencyLead": "شفافية مالية كاملة:",
          "transparencyBody": "لا تدفع اشتراكاً شهرياً، ومستحقات المؤثر محفوظة بأمان حتى إتمام التغطية واعتمادها."
        },
        "creatorSpotlight": {
          "badge": "هل أنت صانع محتوى أو مؤثر؟",
          "heading": "ركّز على إبداعك.. ومستحقاتك مضمونة 100%",
          "bullets": [
            "دعوات من علامات تجارية حقيقية",
            "مستحقات محمية ومضمونة",
            "تطبيق واحد لإدارة زياراتك وتغطياتك"
          ],
          "ctaLabel": "انضم كمؤثر",
          "phone": {
            "verifiedBadge": "حساب موثق",
            "walletLabel": "رصيد المحفظة المضمون",
            "walletAmount": "14,250 ر.س",
            "inviteBadge": "دعوة حملة جديدة",
            "inviteAmount": "3,500 ر.س",
            "inviteVenue": "زيارة مطعم نجد — فرع حطين",
            "inviteDeliverables": "تغطية 3 ستوري انستغرام + تقييم",
            "qrLabel": "باركود تأكيد الزيارة"
          }
        },
        "faq": {
          "heading": "أسئلة شائعة",
          "subtitle": "إجابات مباشرة حول التسعير، الأرشفة الدائمة، وحماية المستحقات.",
          "items": [
            {
              "question": "كيف يعمل نموذج العمولة الثابتة بدون اشتراك شهري؟",
              "answer": "لا تفرض ZMarketeer أي اشتراكات شهرية أو رسوم منصات ثابتة. تدفع العلامة التجارية أو الوكالة عمولة ثابتة وواضحة فقط مقابل كل مؤثر يتم توظيفه فعلياً في الحملة."
            },
            {
              "question": "لماذا لا تتوفر نسخة تجريبية مجانية؟",
              "answer": "لأن استخدام لوحة التحكم، استعراض قاعدة المؤثرين الموثقين، وبناء مساحات عمل العلامات التجارية متاح دون التزام شهري؛ وتبدأ التكلفة فقط عند توظيف مؤثر فعلي، كما نوفر جلسات تعريفية حية مع فريقنا."
            },
            {
              "question": "كيف تعمل الأرشفة الدائمة للتغطيات حتى لو حُذفت؟",
              "answer": "بمجرد ربط التغطية بالحملة عبر تكامل المنصات الرسمي، تقوم ZMarketeer بسحب نسخة عالية الجودة من كل ستوري وريلز وحفظها في أرشيفك الدائم لتبقى متاحة للمراجعة والتقارير حتى بعد انتهاء 24 ساعة."
            },
            {
              "question": "كيف تضمن المنصة مستحقات المؤثرين وجودة التسليم للمعلن؟",
              "answer": "تُحفظ قيمة التعاقد في حساب ضمان مالي (Escrow) عند إطلاق الدعوة. يتسلّم المؤثر مستحقاته تلقائياً بمجرد تنفيذ التغطية واعتمادها من المعلن وفق معايير الحملة المتفق عليها."
            }
          ]
        },
        "finalCta": {
          "heading": "جاهز لإطلاق حملتك القادمة بثقة كاملة؟",
          "subtitle": "ابدأ بتوظيف مؤثرين مرخصين وتابع أثر كل تغطية في لوحة واحدة.",
          "primaryLabel": "أطلق حملتك الآن",
          "secondaryLabel": "احجز جلسة تعريفية"
        }
      }
    },
    "en": {
      "metaTitle": "ZMarketeer — Enterprise Influencer Marketing & Attribution Platform",
      "metaDescription": "Launch, manage, and track multi-branch influencer campaigns with structured workflows, verified attribution, and a pay-per-hire flat commission.",
      "content": {
        "hero": {
          "badge": "Influencer Campaign Management for Brands & Agencies",
          "title": "Hire Real Influencers. Track Every Coverage by the Numbers",
          "subtitle": "Manage your brands and branches, filter verified creators with precision, and keep a permanent archive of every Story and Reel with transparent attribution reports.",
          "primaryCta": "Launch Campaign",
          "secondaryCta": "Book a Demo",
          "trustNote": "No monthly subscriptions — flat fee per hired influencer only, with full escrow protection.",
          "filterPills": {
            "verified": "Verified (Licensed)",
            "engagement": "Engagement > 4.5%",
            "city": "Riyadh",
            "niche": "Food Blogger"
          },
          "dashboard": {
            "brandInitial": "S",
            "campaignTitle": "Olaya Branch Launch — Riyadh",
            "campaignMeta": "12 hired creators · 4 active branches",
            "activeBadge": "Active Campaign",
            "kpis": [
              {
                "label": "Total Reach",
                "value": "482,900"
              },
              {
                "label": "Archived Coverages",
                "value": "38 / 40"
              },
              {
                "label": "Engagement Rate",
                "value": "5.4%",
                "highlight": true
              }
            ],
            "tableHeaders": {
              "creator": "Creator",
              "platform": "Platform",
              "status": "Coverage Status"
            },
            "rows": [
              {
                "initial": "S",
                "name": "Sara Al-Qahtani",
                "meta": "Verified · 185K",
                "platform": "Instagram",
                "status": "Approved",
                "avatarClass": "bg-primary-container text-on-primary-container",
                "statusClass": "bg-success-container text-on-success-container"
              },
              {
                "initial": "F",
                "name": "Faisal Al-Harbi",
                "meta": "Verified · 310K",
                "platform": "TikTok",
                "status": "In Review",
                "avatarClass": "bg-secondary-container text-on-secondary-container",
                "statusClass": "bg-primary-container text-on-primary-container"
              }
            ],
            "impactLabel": "15-Day Impact",
            "impactDelta": "+18.4% Followers",
            "storyArchived": "Story Permanently Archived",
            "branchConfirmed": "Branch Visit Confirmed (QR)"
          }
        },
        "platformsStrip": {
          "ariaLabel": "Supported Platforms",
          "lead": "Direct integration across 6 platforms:"
        },
        "features": {
          "heading": "Why ZMarketeer?",
          "subtitle": "Built for enterprise marketing teams and agencies that measure every dollar and every coverage by real outcomes.",
          "filterCard": {
            "title": "8-Axis Advanced Search & Filtering",
            "description": "Combine boolean operators and numeric thresholds to pinpoint licensed creators with authentic engagement in your target city.",
            "engagementLabel": "Engagement",
            "greaterThan": ">",
            "cityLabel": "City",
            "equals": "=",
            "cityAll": "Riyadh / Jeddah",
            "cityRiyadh": "Riyadh",
            "cityJeddah": "Jeddah",
            "cityCycleTitle": "Click to cycle city filter",
            "licenseLabel": "Has Ad License",
            "creators": [
              {
                "id": "noura",
                "initial": "N",
                "name": "Noura Al-Dosari",
                "subtitle": "Food & Lifestyle · Riyadh",
                "city": "riyadh",
                "engagement": "6.2% Eng.",
                "followers": "240K Followers",
                "badgeClass": "bg-primary-container text-on-primary-container"
              },
              {
                "id": "abdullah",
                "initial": "A",
                "name": "Abdullah Al-Shehri",
                "subtitle": "Tech & Reviews · Jeddah",
                "city": "jeddah",
                "engagement": "5.1% Eng.",
                "followers": "415K Followers",
                "badgeClass": "bg-secondary-container text-on-secondary-container"
              }
            ]
          },
          "workspaceCard": {
            "title": "Dedicated Workspace per Brand & Branch",
            "description": "Separate your brands cleanly and schedule branch visits with scannable QR check-ins.",
            "scheduleLabel": "Visit Schedule",
            "qrAriaLabel": "QR Check-in Pass",
            "workspaces": [
              {
                "initial": "S",
                "name": "Sulaf Roastery — 4 Branches",
                "branch": "Tahlia Branch — Riyadh",
                "schedule": "Thu 8:00 PM · Check-in Pass"
              },
              {
                "initial": "N",
                "name": "Najd Hospitality — 6 Branches",
                "branch": "Hittin Branch — Riyadh",
                "schedule": "Fri 7:30 PM · Check-in Pass"
              }
            ]
          },
          "archiveCard": {
            "title": "Permanent Archiving for Every Coverage — Even If Deleted",
            "description": "Never lose a Story after 24 hours. Every deliverable is archived in full quality for review and sign-off."
          },
          "impactCard": {
            "title": "Campaign Reports Measuring Real Impact",
            "description": "Tie every coverage directly to brand follower lift, website link clicks, and promo code redemptions.",
            "followersLabel": "Brand Followers Before & After",
            "clicksLabel": "Tracked Link Clicks",
            "clicksValue": "3,840 Clicks",
            "promoLabel": "Promo Code Redemptions",
            "promoValue": "412 Orders",
            "chartLabel": "Daily Campaign Interactions (Last 14 Days)",
            "chartPeak": "Day 9 Peak: 6,420"
          }
        },
        "workflow": {
          "heading": "How We Protect Both Brand & Creator",
          "subtitle": "A transparent 4-step workflow that safeguards campaign quality for brands and guarantees creator payouts.",
          "exploreLink": "Explore full workflow ➔",
          "steps": [
            {
              "num": "1",
              "title": "Select Creators Precisely",
              "description": "Filter by platform, ad license, and geographic location.",
              "active": false
            },
            {
              "num": "2",
              "title": "Launch Campaign or Visit",
              "description": "Schedule branch visits and activate QR check-in passes.",
              "active": false
            },
            {
              "num": "3",
              "title": "Review Archived Coverages",
              "description": "Approve deliverables directly or request edits with clear notes.",
              "active": false
            },
            {
              "num": "4",
              "title": "Guaranteed Payout & Report",
              "description": "Creator payouts release automatically upon brand approval.",
              "active": true
            }
          ],
          "transparencyLead": "Full Financial Transparency:",
          "transparencyBody": "Zero monthly subscriptions, and creator payouts remain safely in escrow until coverage is delivered and approved."
        },
        "creatorSpotlight": {
          "badge": "Are you a content creator or influencer?",
          "heading": "Focus on Creating. Your Payouts Are 100% Guaranteed",
          "bullets": [
            "Direct invitations from verified brands",
            "Escrow-protected, guaranteed payouts",
            "One app to manage branch visits and deliverables"
          ],
          "ctaLabel": "Join as a Creator",
          "phone": {
            "verifiedBadge": "Verified",
            "walletLabel": "Escrow Wallet Balance",
            "walletAmount": "14,250 SAR",
            "inviteBadge": "New Campaign Invite",
            "inviteAmount": "3,500 SAR",
            "inviteVenue": "Najd Restaurant — Hittin Branch",
            "inviteDeliverables": "3 Instagram Stories + Google Maps Review",
            "qrLabel": "Branch Visit QR Pass"
          }
        },
        "faq": {
          "heading": "Frequently Asked Questions",
          "subtitle": "Clear answers on our flat-fee model, permanent archiving, and escrow payout protection.",
          "items": [
            {
              "question": "How does the flat-fee model work without a monthly subscription?",
              "answer": "ZMarketeer charges zero monthly SaaS subscriptions or recurring seat fees. Brands and agencies pay a transparent flat commission only for each influencer actually hired in a campaign."
            },
            {
              "question": "Why isn't there a free trial?",
              "answer": "Because exploring the creator directory, setting up brand workspaces, and planning campaigns carry no monthly commitment. You only pay when you hire a verified creator—and we offer live guided demos with our team."
            },
            {
              "question": "How does permanent coverage archiving work even if a Story is deleted?",
              "answer": "Once a creator's deliverable is linked to your campaign via official platform integrations, ZMarketeer captures and stores a full-resolution copy in your permanent archive—remaining accessible long after 24 hours."
            },
            {
              "question": "How do you protect creator payouts and brand deliverable quality?",
              "answer": "Campaign funds are held securely in escrow when an invitation is accepted. Payouts are released automatically to the creator as soon as the brand reviews and approves the archived coverage."
            }
          ]
        },
        "finalCta": {
          "heading": "Ready to Launch Your Next Campaign with Complete Confidence?",
          "subtitle": "Hire licensed creators and track the real impact of every coverage from one workspace.",
          "primaryLabel": "Launch Campaign",
          "secondaryLabel": "Book a Demo"
        }
      }
    }
  },
  "how-it-works": {
    "ar": {
      "metaTitle": "كيف تعمل المنصة — ZMarketeer",
      "metaDescription": "تعرف على سير العمل المهيكل من أربع مراحل في ZMarketeer لإطلاق وإدارة وقياس حملات المؤثرين للعلامات التجارية والوكالات.",
      "content": {
        "hero": {
          "badge": "آلية العمل من الاختيار إلى الصرف",
          "title": "أربع خطوات واضحة.. من اختيار المؤثر إلى إثبات الأثر",
          "subtitle": "صُممت ZMarketeer لتلغي العشوائية في حملات المؤثرين: توثيق مسبق للتراخيص، جدولة فروع بالباركود، أرشفة دائمة لكل تغطية، وضمان مالي يحمي المعلن والمؤثر.",
          "primaryCta": "أطلق حملتك الآن",
          "secondaryCta": "احجز جلسة تعريفية"
        },
        "stage1": {
          "eyebrow": "الاختيار والفلترة",
          "title": "1. اختر مؤثريك بدقة من 8 محاور",
          "description": "بدلاً من التخمين أو البحث اليدوي، ركّب شروط البحث المنطقية للوصول إلى مؤثرين مرخصين إعلانياً وبنسب تفاعل حقيقية في مدينتك المستهدفة.",
          "bullets": [
            "تصفية بالترخيص الإعلاني الساري والموقع الجغرافي",
            "مقارنة معدل التفاعل ونمو المتابعين خلال 15 يوماً"
          ],
          "filterEngagement": "تفاعل > 4.5%",
          "filterCity": "الرياض",
          "filterLicense": "ترخيص إعلاني موثق",
          "creators": [
            {
              "initial": "ن",
              "name": "نورة الدوسري",
              "subtitle": "فود بلوجر · Instagram & TikTok",
              "engagement": "6.2% تفاعل",
              "followers": "240K متابع",
              "badgeClass": "bg-primary-container text-on-primary-container"
            },
            {
              "initial": "ف",
              "name": "فيصل الحربي",
              "subtitle": "مراجعات مطاعم · TikTok",
              "engagement": "5.1% تفاعل",
              "followers": "310K متابع",
              "badgeClass": "bg-secondary-container text-on-secondary-container"
            }
          ]
        },
        "stage2": {
          "eyebrow": "الإطلاق والجدولة",
          "title": "2. أطلق الحملة وجدول زيارات فروعك",
          "description": "أرسل دعوات التوظيف مع تحديد المخرجات المطلوبة، وفعّل باركود الحضور (QR) لكل فرع لتوثيق زيارة المؤثر لحظة وصوله.",
          "bullets": [
            "مساحة عمل مستقلة لكل علامة تجارية وفروعها",
            "حجز الميزانية في حساب الضمان المالي فور قبول الدعوة"
          ],
          "brandInitial": "س",
          "brandBranch": "محمصة سُلاف — فرع التحلية",
          "visitBadge": "زيارة مجدولة",
          "passLabel": "بطاقة دخول الفرع (QR Check-in)",
          "passTime": "الخميس 8:00 مساءً",
          "deliverables": "المطلوب: 3 ستوري انستغرام + تقييم خرائط جوجل",
          "passCode": "PASS #409-RYD · مفعّل"
        },
        "stage3": {
          "eyebrow": "الأرشفة والاعتماد",
          "title": "3. راجع التغطيات المؤرشفة.. حتى لو حُذفت",
          "description": "بمجرد نشر الستوري أو الريلز، تسحب المنصة نسخة كاملة وتحفظها في أرشيفك الدائم لتراجعها وتعتمدها أو تطلب تعديلها بأسباب واضحة."
        },
        "stage4": {
          "eyebrow": "الصرف والتقارير",
          "title": "4. صرف مضمون وتقرير أثر متكامل",
          "description": "فور اعتمادك للتغطية، تُحوّل المستحقات تلقائياً لمحفظة المؤثر، ويصدر لك تقرير قياس أثر يربط الحملة بنمو المتابعين والزيارات والمبيعات.",
          "payoutBanner": "تم اعتماد التغطية وتحويل مستحقات المؤثر تلقائياً",
          "payoutAmount": "3,500 ر.س",
          "followersLabel": "متابعو البراند",
          "clicksLabel": "نقرات الموقع",
          "clicksValue": "3,840 نقرة",
          "promoLabel": "أكواد الخصم",
          "promoValue": "412 استخدام"
        },
        "comparison": {
          "heading": "نظام عادل للطرفين",
          "subtitle": "كل خطوة مصممة لتمنح العلامة التجارية يقين التنفيذ وتمنح المؤثر أمان المستحقات.",
          "brands": {
            "badge": "للمعلنين والوكالات",
            "title": "تحكم كامل ونتائج موثقة",
            "bullets": [
              "بدون اشتراكات شهرية — عمولة ثابتة فقط عند توظيف المؤثر.",
              "أرشفة دائمة للستوري والريلز قبل اختفائها أو حذفها.",
              "تقارير تقيس نمو البراند، النقرات، وأكواد الخصم."
            ]
          },
          "creators": {
            "badge": "للمؤثرين وصناع المحتوى",
            "title": "مستحقات محفوظة وتنسيق واضح",
            "bullets": [
              "مبلغ التعاقد محجوز مسبقاً في الضمان المالي قبل بدء التنفيذ.",
              "تطبيق واحد لمواعيد الزيارات وباركود الدخول وتفاصيل الحملة.",
              "تحويل تلقائي للمحفظة فور اعتماد التغطية."
            ]
          }
        },
        "finalCta": {
          "heading": "جاهز لتجربة مسار عمل واضح ومضمون النتائج؟",
          "subtitle": "ابدأ بتوظيف مؤثرين مرخصين وتابع كل تغطية وأثرها بالأرقام.",
          "primaryLabel": "أطلق حملتك الآن",
          "secondaryLabel": "احجز جلسة تعريفية"
        }
      }
    },
    "en": {
      "metaTitle": "How It Works — ZMarketeer",
      "metaDescription": "Explore ZMarketeer’s four-stage workflow for discovering verified creators, delivering structured campaign briefs, and measuring branch ROI.",
      "content": {
        "hero": {
          "badge": "End-to-End Campaign Workflow",
          "title": "Four clear steps.. from creator selection to proven impact",
          "subtitle": "ZMarketeer eliminates guesswork in MENA influencer campaigns: pre-verified advertising licenses, QR branch check-ins, permanent Story archiving, and escrow protection for both brand and creator.",
          "primaryCta": "Launch Campaign",
          "secondaryCta": "Book a Demo"
        },
        "stage1": {
          "eyebrow": "DISCOVERY & FILTERING",
          "title": "1. Filter creators across 8 precision axes",
          "description": "Instead of manual outreach, combine Boolean search filters to reach licensed creators with verified engagement in your target city.",
          "bullets": [
            "Filter by active advertising license and city",
            "Compare engagement rate and 15-day follower growth"
          ],
          "filterEngagement": "Engagement > 4.5%",
          "filterCity": "Riyadh",
          "filterLicense": "Mawthooq Licensed",
          "creators": [
            {
              "initial": "N",
              "name": "Noura Al-Dosari",
              "subtitle": "Food Blogger · Instagram & TikTok",
              "engagement": "6.2% ER",
              "followers": "240K Followers",
              "badgeClass": "bg-primary-container text-on-primary-container"
            },
            {
              "initial": "F",
              "name": "Faisal Al-Harbi",
              "subtitle": "Restaurant Reviews · TikTok",
              "engagement": "5.1% ER",
              "followers": "310K Followers",
              "badgeClass": "bg-secondary-container text-on-secondary-container"
            }
          ]
        },
        "stage2": {
          "eyebrow": "LAUNCH & SCHEDULING",
          "title": "2. Launch campaigns and schedule branch visits",
          "description": "Send hiring invitations with clear deliverables and issue QR check-in passes per branch to verify creator arrival on site.",
          "bullets": [
            "Dedicated workspace per brand and branch",
            "Budget locked in escrow upon invite acceptance"
          ],
          "brandInitial": "S",
          "brandBranch": "Sulaf Roastery — Tahlia Branch",
          "visitBadge": "Scheduled Visit",
          "passLabel": "Branch QR Check-in Pass",
          "passTime": "Thursday, 8:00 PM",
          "deliverables": "Deliverables: 3 Instagram Stories + Google Maps Review",
          "passCode": "PASS #409-RYD · ACTIVE"
        },
        "stage3": {
          "eyebrow": "ARCHIVING & APPROVAL",
          "title": "3. Review archived coverages.. even if deleted",
          "description": "The moment a Story or Reel goes live, ZMarketeer captures a permanent copy in your archive so you can approve or request edits with clear notes."
        },
        "stage4": {
          "eyebrow": "PAYOUT & ATTRIBUTION",
          "title": "4. Automated payout and full attribution report",
          "description": "Once you approve, funds transfer automatically to the creator wallet and an attribution report links the campaign to follower lift, clicks, and sales.",
          "payoutBanner": "Coverage approved & creator payout released",
          "payoutAmount": "SAR 3,500",
          "followersLabel": "Brand Followers",
          "clicksLabel": "Website Clicks",
          "clicksValue": "3,840 clicks",
          "promoLabel": "Promo Codes",
          "promoValue": "412 redemptions"
        },
        "comparison": {
          "heading": "Built fairly for both sides",
          "subtitle": "Every step gives brands execution certainty and gives creators guaranteed payouts.",
          "brands": {
            "badge": "For Brands & Agencies",
            "title": "Full control & verified outcomes",
            "bullets": [
              "No monthly subscriptions — flat commission only per hired creator.",
              "Permanent archive for Stories and Reels before they expire.",
              "Reports linking campaigns to brand growth, clicks, and promo codes."
            ]
          },
          "creators": {
            "badge": "For Creators & Influencers",
            "title": "Protected funds & clear briefs",
            "bullets": [
              "Contract budget locked in escrow before production starts.",
              "One place for visit schedules, QR passes, and campaign briefs.",
              "Automatic wallet payout as soon as coverage is approved."
            ]
          }
        },
        "finalCta": {
          "heading": "Ready for a transparent, measurable workflow?",
          "subtitle": "Start hiring licensed creators and track every coverage and its impact in numbers.",
          "primaryLabel": "Launch Campaign",
          "secondaryLabel": "Book a Demo"
        }
      }
    }
  },
  "influencers": {
    "ar": {
      "metaTitle": "للمؤثرين وصناع المحتوى — ZMarketeer",
      "metaDescription": "انضم إلى بوابة صناع المحتوى المعتمدة في ZMarketeer لتلقي دعوات حملات مهيكلة ببيانات واضحة وتنسيق مباشر دون عمولات.",
      "content": {
        "hero": {
          "badge": "بوابة المؤثرين وصناع المحتوى المعتمدين",
          "title": "تعاون مع كبرى العلامات التجارية.. بمستحقات مضمونة 100%",
          "subtitle": "استقبل دعوات الحملات المناسبة لمجالك، نظّم زيارات الفروع بباركود الحضور، واحصل على مستحقاتك تلقائياً فور اعتماد التغطية.",
          "primaryCta": "انضم كمؤثر الآن",
          "secondaryCta": "شروط الاعتماد والتوثيق",
          "footnote": "حماية مالية كاملة — مبلغ التعاقد يُحجز مسبقاً في الضمان قبل بدء التصوير، بدون تأخير أو مطالبات يدوية."
        },
        "inviteCard": {
          "initial": "ن",
          "name": "نورة الدوسري",
          "handle": "@noura.lifestyle • الرياض",
          "licenseBadge": "ترخيص إعلاني موثّق",
          "escrowBalanceLabel": "الرصيد المحجوز في الضمان المالي",
          "escrowBalanceInitial": "8,400 ر.س",
          "escrowBalanceAccepted": "11,200 ر.س",
          "activeCampaignsLabel": "حملات قيد التنفيذ",
          "activeCampaignsInitial": "3 حملات",
          "activeCampaignsAccepted": "4 حملات",
          "autoPayoutLabel": "تحويل تلقائي",
          "autoPayoutStatus": "مفعّل",
          "inviteBadgeNew": "دعوة حملة جديدة",
          "inviteBadgeAccepted": "تم القبول",
          "brandTitle": "محمصة سُلاف – فرع التحلية",
          "fee": "2,800 ر.س",
          "deliverablesLabel": "المخرجات المطلوبة",
          "deliverablesValue": "3 ستوري + تقييم خرائط",
          "scheduleLabel": "موعد الزيارة",
          "scheduleValue": "الخميس • 8:00 م",
          "budgetLabel": "حالة الميزانية",
          "budgetValue": "محجوزة بالضمان",
          "briefText": "ملاحظة العلامة التجارية: إبراز قائمة القهوة المختصة الجديدة، مسح باركود الحضور عند الوصول للفرع، وتثبيت رابط الموقع في الستوري الثالثة.",
          "inviteMeta": "INVITE #ZM-5042 • QR PASS READY",
          "showBriefLabel": "عرض التفاصيل",
          "hideBriefLabel": "إخفاء التفاصيل",
          "acceptLabel": "قبول الدعوة",
          "acceptedLabel": "تم الحجز بالضمان ✓"
        },
        "advantage": {
          "eyebrowSecondary": "مزايا المؤثرين",
          "heading": "بيئة عمل احترافية تحفظ وقتك وحقك",
          "subtitle": "بدلاً من الرسائل المتفرقة والمطالبات المالية، تدير ZMarketeer كامل دورة الحملة في مسار واحد شفاف.",
          "escrowCard": {
            "title": "1. ضمان مالي قبل أن تبدأ التصوير",
            "description": "لا تبدأ أي حملة إلا بعد إيداع العلامة التجارية كامل مبلغ التعاقد في حساب الضمان، ليُصرف تلقائياً إلى محفظتك فور اعتماد التغطية.",
            "header": "مسار الضمان المالي للحملة",
            "lockedAmount": "3,500 ر.س محجوزة",
            "milestones": [
              {
                "code": "01 ✓",
                "label": "حجز الميزانية",
                "state": "done"
              },
              {
                "code": "02 ✓",
                "label": "مسح QR الفرع",
                "state": "done"
              },
              {
                "code": "03 •",
                "label": "اعتماد التغطية",
                "state": "active"
              },
              {
                "code": "04",
                "label": "تحويل للمحفظة",
                "state": "pending"
              }
            ]
          },
          "archiveCard": {
            "badge": "إثبات تسليم موثّق",
            "title": "2. أرشفة تحفظ حقك حتى بعد 24 ساعة",
            "description": "بمجرد نشرك للستوري أو الريلز، تسجل المنصة وقت النشر وتؤرشف النسخة تلقائياً كإثبات تسليم معتمد أمام المعلن.",
            "mediaLabel": "Instagram Reels • 00:28",
            "statusBadge": "تم التسليم في الموعد",
            "archiveId": "ARCHIVE_ID #ZM-91204",
            "timestamp": "09:42 م"
          },
          "mediaKitCard": {
            "title": "3. ملف إحصائيات حي بدون PDF",
            "description": "تعرض المنصة للمعلنين نمو متابعيك ونسب تفاعلك الحقيقية تلقائياً لترفع فرص اختيارك في الحملات الكبرى.",
            "growthLabel": "نمو الحساب (15 يوماً)",
            "growthValue": "+14.2%",
            "engagementLabel": "التفاعل:",
            "engagementValue": "5.8%",
            "primaryCity": "الرياض",
            "primaryCityShare": "62%",
            "secondaryCity": "جدة",
            "secondaryCityShare": "24%"
          },
          "qrCard": {
            "title": "4. تنسيق مواعيد الفروع ببطاقة QR",
            "description": "لا مزيد من انتظار الموافقات على الباب؛ احصل على بطاقة دخول إلكترونية توثق وصولك للفرع وتسهّل استقبالك فوراً.",
            "upcomingBadge": "زيارة قادمة",
            "upcomingVenue": "مطعم نجد – العليا",
            "upcomingTime": "الجمعة • 7:30 م",
            "confirmedBadge": "تم التأكيد",
            "confirmedVenue": "متجر أطياف – رد سي",
            "confirmedTime": "الأربعاء • 5:00 م"
          }
        },
        "onboarding": {
          "heading": "ثلاث خطوات لتفعيل حسابك كمؤثر",
          "subtitle": "عملية تسجيل سريعة تضمن جودة الحسابات وتفتح لك باب التعاون مع العلامات التجارية الموثوقة.",
          "steps": [
            {
              "code": "01 / CONNECT",
              "title": "ربط حساباتك الرسمية",
              "description": "اربط حساباتك على انستغرام، تيك توك، سناب شات، أو X لمزامنة إحصائياتك الحقيقية تلقائياً."
            },
            {
              "code": "02 / VERIFY",
              "title": "توثيق الترخيص الإعلاني",
              "description": "أضف رقم الترخيص الإعلاني الساري (مثل موثوق في السعودية) لتظهر بشارة التوثيق أمام الوكالات."
            },
            {
              "code": "03 / EARN",
              "title": "استقبال الدعوات والصرف",
              "description": "اقبل الدعوات المناسبة لجدولك، نفّذ التغطية، واستلم مستحقاتك بتحويل مباشر لحسابك البنكي."
            }
          ]
        },
        "finalCta": {
          "heading": "جاهز لاستقبال دعوات حملات موثوقة؟",
          "subtitle": "انضم لشبكة المؤثرين المعتمدين في الشرق الأوسط وشمال أفريقيا ووثّق حسابك في دقائق.",
          "primaryLabel": "انضم كمؤثر الآن",
          "secondaryLabel": "تواصل مع فريق المؤثرين"
        }
      }
    },
    "en": {
      "metaTitle": "For Creators — ZMarketeer",
      "metaDescription": "Join ZMarketeer’s verified creator portal to receive clear campaign briefs, structured timelines, and direct brand coordination with zero creator fees.",
      "content": {
        "hero": {
          "badge": "Verified MENA Creators Portal",
          "title": "Partner with leading brands.. with 100% guaranteed payouts",
          "subtitle": "Receive curated campaign invitations, organize branch visits with QR check-in passes, and get paid automatically upon coverage approval.",
          "primaryCta": "Join as a Creator",
          "secondaryCta": "Verification Criteria",
          "footnote": "Full financial protection — the contract amount is locked in escrow before filming begins, with zero manual invoicing."
        },
        "inviteCard": {
          "initial": "N",
          "name": "Noura Al-Dosari",
          "handle": "@noura.lifestyle • Riyadh",
          "licenseBadge": "Mawthooq Licensed",
          "escrowBalanceLabel": "Escrow Protected Balance",
          "escrowBalanceInitial": "SAR 8,400",
          "escrowBalanceAccepted": "SAR 11,200",
          "activeCampaignsLabel": "Active Campaigns",
          "activeCampaignsInitial": "3 Campaigns",
          "activeCampaignsAccepted": "4 Campaigns",
          "autoPayoutLabel": "Auto Payout",
          "autoPayoutStatus": "Enabled",
          "inviteBadgeNew": "New Invite",
          "inviteBadgeAccepted": "Accepted",
          "brandTitle": "Sulaf Roastery — Tahlia Branch",
          "fee": "SAR 2,800",
          "deliverablesLabel": "Deliverables",
          "deliverablesValue": "3 Stories + Maps Review",
          "scheduleLabel": "Visit Schedule",
          "scheduleValue": "Thu • 8:00 PM",
          "budgetLabel": "Budget Status",
          "budgetValue": "Locked in Escrow",
          "briefText": "Campaign Brief: Highlight the seasonal specialty roast, scan the branch QR pass on arrival, and attach the tracked store link on Story #3.",
          "inviteMeta": "INVITE #ZM-5042 • QR PASS READY",
          "showBriefLabel": "View Brief",
          "hideBriefLabel": "Hide Brief",
          "acceptLabel": "Accept Invite",
          "acceptedLabel": "Confirmed ✓"
        },
        "advantage": {
          "eyebrowSecondary": "BUILT FOR PROFESSIONALS",
          "heading": "A professional workflow that protects your time and earnings",
          "subtitle": "Instead of scattered DMs and payment delays, ZMarketeer runs the entire campaign lifecycle in one transparent flow.",
          "escrowCard": {
            "title": "1. Escrow guarantee before you film",
            "description": "No campaign starts until the brand deposits the full fee into escrow, releasing automatically to your wallet upon approval.",
            "header": "Campaign Escrow Milestones",
            "lockedAmount": "SAR 3,500 Locked",
            "milestones": [
              {
                "code": "01 ✓",
                "label": "Budget Locked",
                "state": "done"
              },
              {
                "code": "02 ✓",
                "label": "Branch QR Scan",
                "state": "done"
              },
              {
                "code": "03 •",
                "label": "Approval",
                "state": "active"
              },
              {
                "code": "04",
                "label": "Wallet Payout",
                "state": "pending"
              }
            ]
          },
          "archiveCard": {
            "badge": "VERIFIED DELIVERY",
            "title": "2. Proof of delivery past 24 hours",
            "description": "The moment your Story or Reel is published, ZMarketeer timestamps and archives it as verified delivery proof.",
            "mediaLabel": "Instagram Reels • 00:28",
            "statusBadge": "Delivered on Time",
            "archiveId": "ARCHIVE_ID #ZM-91204",
            "timestamp": "09:42 PM"
          },
          "mediaKitCard": {
            "title": "3. Live media kit, no static PDFs",
            "description": "Your verified follower growth and real engagement rates are showcased to brands automatically.",
            "growthLabel": "15-Day Account Growth",
            "growthValue": "+14.2%",
            "engagementLabel": "Engagement:",
            "engagementValue": "5.8%",
            "primaryCity": "Riyadh",
            "primaryCityShare": "62%",
            "secondaryCity": "Jeddah",
            "secondaryCityShare": "24%"
          },
          "qrCard": {
            "title": "4. Seamless branch visits with QR passes",
            "description": "No waiting at the door for approvals—present your digital QR pass to log arrival and get welcomed immediately.",
            "upcomingBadge": "Upcoming Visit",
            "upcomingVenue": "Najd Grill — Olaya",
            "upcomingTime": "Fri • 7:30 PM",
            "confirmedBadge": "Confirmed",
            "confirmedVenue": "Atyaf Store — Red Sea",
            "confirmedTime": "Wed • 5:00 PM"
          }
        },
        "onboarding": {
          "heading": "Three steps to activate your creator profile",
          "subtitle": "A fast verification process that maintains network quality and connects you with trusted brands.",
          "steps": [
            {
              "code": "01 / CONNECT",
              "title": "Link your official accounts",
              "description": "Connect Instagram, TikTok, Snapchat, or X to sync your verified audience metrics automatically."
            },
            {
              "code": "02 / VERIFY",
              "title": "Verify your ad license",
              "description": "Add your active advertising license (such as Mawthooq in Saudi Arabia) to display the verified badge."
            },
            {
              "code": "03 / EARN",
              "title": "Accept invites & get paid",
              "description": "Accept campaigns that fit your schedule, deliver coverage, and receive direct bank payouts."
            }
          ]
        },
        "finalCta": {
          "heading": "Ready to receive verified brand invitations?",
          "subtitle": "Join MENA's verified creator network and get your profile approved in minutes.",
          "primaryLabel": "Join as a Creator",
          "secondaryLabel": "Contact Creator Team"
        }
      }
    }
  },
  "contact": {
    "ar": {
      "metaTitle": "تواصل معنا — ZMarketeer",
      "metaDescription": "احجز عرضاً توضيحياً مباشراً أو تواصل مع فريق ZMarketeer لاستفسارات المؤسسات والوكالات وطلبات صناع المحتوى.",
      "content": {
        "badge": "تواصل مباشر وجلسات تعريفية",
        "title": "تحدّث مع فريقنا.. أو احجز جلسة تعريفية",
        "subtitle": "سواء كنت تدير علامة تجارية متعددة الفروع أو وكالة تسويق، نساعدك في إعداد مساحة عملك واستعراض آلية توظيف المؤثرين خلال 15 دقيقة.",
        "demoCard": {
          "eyebrow": "LIVE DEMO • 15 MIN",
          "badge": "بدون التزام",
          "heading": "ماذا تشمل الجلسة التعريفية؟",
          "bullets": [
            "استعراض حي لفلترة المؤثرين من 8 محاور في مدينتك",
            "تجربة باركود حضور الفروع والأرشفة الدائمة للستوري",
            "تجهيز مساحة عمل علامتك التجارية وفروعها"
          ]
        },
        "form": {
          "heading": "أرسل طلبك أو احجز موعداً",
          "subtitle": "اختر نوع الطلب وسيتواصل معك المختص مباشرة.",
          "code": "FORM #ZM-CONTACT",
          "tablistAriaLabel": "نوع الاستفسار",
          "tabs": [
            {
              "id": "demo",
              "label": "حجز جلسة تعريفية"
            },
            {
              "id": "enterprise",
              "label": "شراكات والوكالات"
            },
            {
              "id": "creator",
              "label": "استفسار المؤثرين"
            }
          ],
          "fullNameLabel": "الاسم الكامل",
          "fullNamePlaceholder": "مثال: سارة العتيبي",
          "fullNameError": "يرجى إدخال الاسم الكامل (حرفان على الأقل).",
          "emailLabel": "البريد الإلكتروني",
          "emailError": "يرجى إدخال بريد إلكتروني صحيح للعمل.",
          "companyLabelBrand": "اسم العلامة التجارية أو الوكالة",
          "companyLabelCreator": "اسم الحساب أو رقم الترخيص",
          "companyPlaceholderBrand": "مثال: محمصة سُلاف",
          "companyPlaceholderCreator": "@handle • #Mawthooq",
          "phoneLabel": "رقم الجوال (واتساب)",
          "scaleLabel": "حجم النشاط أو الفروع",
          "scaleOptions": [
            {
              "value": "1-3",
              "label": "علامة تجارية (1 – 3 فروع)"
            },
            {
              "value": "4-15",
              "label": "علامة تجارية (4 – 15 فرعاً)"
            },
            {
              "value": "agency",
              "label": "وكالة تسويق (+15 علامة تجارية)"
            },
            {
              "value": "creator",
              "label": "مؤثر / صانع محتوى"
            }
          ],
          "cityLabel": "المدينة / السوق المستهدف",
          "cityPlaceholder": "مثال: الرياض، جدة، دبي",
          "messageLabel": "تفاصيل الحملة أو الاستفسار",
          "messagePlaceholder": "أخبرنا عن أهداف حملتك القادمة أو الوقت المناسب للجلسة التعريفية...",
          "successMessage": "تم استلام طلبك بنجاح! سيتواصل معك فريق ZMarketeer خلال أقل من 4 ساعات عمل.",
          "submitIdle": "إرسال الطلب وحجز الموعد",
          "submitBusy": "جاري الإرسال...",
          "footnote": "بدون اشتراكات شهرية — عمولة ثابتة لكل مؤثر يتم توظيفه فقط، مع ضمان كامل للمستحقات."
        },
        "slaCards": [
          {
            "code": "01 / RESPONSE SLA",
            "metric": "أقل من 4 ساعات",
            "description": "متوسط زمن الاستجابة لطلبات العلامات التجارية والوكالات خلال ساعات العمل الرسمية."
          },
          {
            "code": "02 / LIVE SETUP",
            "metric": "15 دقيقة فقط",
            "description": "جلسة مركّزة لتجهيز حساب العلامة التجارية، الفروع، وإطلاق أول حملة اختبارية."
          },
          {
            "code": "03 / ZERO SUBSCRIPTION",
            "metric": "0 ر.س اشتراك",
            "description": "لا توجد باقات أو اشتراكات شهرية؛ تُحتسب العمولة الثابتة فقط عند توظيف المؤثر."
          }
        ]
      }
    },
    "en": {
      "metaTitle": "Contact Us — ZMarketeer",
      "metaDescription": "Book a live walkthrough or contact the ZMarketeer team for enterprise agency workspaces and creator onboarding inquiries.",
      "content": {
        "badge": "Direct Contact & Live Demos",
        "title": "Talk to our team.. or book a tailored demo",
        "subtitle": "Whether you manage a multi-branch brand or a marketing agency, we'll help set up your workspace and walk through creator hiring in 15 minutes.",
        "demoCard": {
          "eyebrow": "LIVE DEMO • 15 MIN",
          "badge": "No commitment",
          "heading": "What we cover in the demo",
          "bullets": [
            "Live walkthrough of 8-axis creator filtering in your city",
            "Branch QR check-in passes and permanent Story archiving",
            "Brand & branch workspace setup"
          ]
        },
        "form": {
          "heading": "Send a request or book a slot",
          "subtitle": "Select your inquiry type and a specialist will reach out directly.",
          "code": "FORM #ZM-CONTACT",
          "tablistAriaLabel": "Inquiry Type",
          "tabs": [
            {
              "id": "demo",
              "label": "Book a Demo"
            },
            {
              "id": "enterprise",
              "label": "Agency Partnerships"
            },
            {
              "id": "creator",
              "label": "Creator Inquiry"
            }
          ],
          "fullNameLabel": "Full Name",
          "fullNamePlaceholder": "e.g., Sarah Al-Otaibi",
          "fullNameError": "Please enter your full name (at least 2 characters).",
          "emailLabel": "Work Email",
          "emailError": "Please enter a valid work email address.",
          "companyLabelBrand": "Brand or Agency Name",
          "companyLabelCreator": "Creator Handle or License ID",
          "companyPlaceholderBrand": "e.g., Sulaf Roastery",
          "companyPlaceholderCreator": "@handle • #Mawthooq",
          "phoneLabel": "Mobile / WhatsApp",
          "scaleLabel": "Business or Branch Scale",
          "scaleOptions": [
            {
              "value": "1-3",
              "label": "Brand (1 – 3 branches)"
            },
            {
              "value": "4-15",
              "label": "Brand (4 – 15 branches)"
            },
            {
              "value": "agency",
              "label": "Marketing Agency (15+ brands)"
            },
            {
              "value": "creator",
              "label": "Creator / Influencer"
            }
          ],
          "cityLabel": "Target City / Market",
          "cityPlaceholder": "e.g., Riyadh, Jeddah, Dubai",
          "messageLabel": "Campaign Details or Inquiry",
          "messagePlaceholder": "Tell us about your upcoming campaign goals or preferred demo time...",
          "successMessage": "Request received! Our team will reach out within 4 business hours.",
          "submitIdle": "Submit Request & Book Demo",
          "submitBusy": "Sending Request...",
          "footnote": "No monthly subscriptions — flat fee per hired creator only, with full escrow protection."
        },
        "slaCards": [
          {
            "code": "01 / RESPONSE SLA",
            "metric": "Under 4 Hours",
            "description": "Average response time for brand and agency inquiries during business hours."
          },
          {
            "code": "02 / LIVE SETUP",
            "metric": "15 Minutes",
            "description": "Focused session to configure your brand, branches, and first campaign."
          },
          {
            "code": "03 / ZERO SUBSCRIPTION",
            "metric": "SAR 0 Monthly",
            "description": "No recurring plans or seat fees; flat commission applies only when hiring a creator."
          }
        ]
      }
    }
  },
  "privacy-policy": {
    "ar": {
      "metaTitle": "سياسة الخصوصية — ZMarketeer",
      "metaDescription": "تعرف على كيفية جمع ومعالجة وحماية البيانات في منصة ZMarketeer للعلامات التجارية والوكالات وصناع المحتوى.",
      "content": {
        "badge": "الوثائق القانونية والامتثال",
        "title": "سياسة الخصوصية وحماية البيانات",
        "subtitle": "تلتزم منصة ZMarketeer بحماية خصوصية بيانات العلامات التجارية والوكالات والمؤثرين وفق نظام حماية البيانات الشخصية (PDPL) ومعايير الربط الرسمية مع منصات التواصل الاجتماعي.",
        "lastUpdated": "آخر تحديث: 14 ديسمبر 2026",
        "version": "VERSION 2.4",
        "complianceTag": "متوافق مع Meta & TikTok APIs",
        "tocHeading": "محتويات الوثيقة",
        "tocAriaLabel": "فهرس سياسة الخصوصية",
        "tocItems": [
          {
            "id": "sec-1",
            "num": "01",
            "label": "البيانات التي نجمعها"
          },
          {
            "id": "sec-2",
            "num": "02",
            "label": "كيفية استخدام البيانات"
          },
          {
            "id": "sec-3",
            "num": "03",
            "label": "الأرشفة الدائمة للستوري والريلز"
          },
          {
            "id": "sec-4",
            "num": "04",
            "label": "مشاركة البيانات والأطراف الثالثة"
          },
          {
            "id": "sec-5",
            "num": "05",
            "label": "أمان البيانات والاحتفاظ بها"
          },
          {
            "id": "sec-6",
            "num": "06",
            "label": "حقوقك والتحكم ببياناتك"
          },
          {
            "id": "sec-7",
            "num": "07",
            "label": "مسؤول حماية البيانات"
          }
        ],
        "sidebarCard": {
          "eyebrow": "DATA DELETION",
          "heading": "طلب حذف البيانات",
          "body": "يمكنك إلغاء ربط حساباتك الاجتماعية في أي وقت من إعدادات الحساب، أو طلب حذف كامل لبياناتك عبر مراسلتنا.",
          "email": "privacy@zmarketeer.com"
        },
        "sections": [
          {
            "id": "sec-1",
            "code": "SECTION 01",
            "heading": "1. البيانات التي نجمعها",
            "paragraphs": [
              "نجمع فقط البيانات اللازمة لتشغيل منصة إدارة الحملات وتوثيق النتائج بين المعلنين والمؤثرين، وتشمل:"
            ],
            "bullets": [
              {
                "lead": "بيانات التسجيل والهوية:",
                "text": "الاسم، البريد الإلكتروني للعمل، رقم الجوال، اسم العلامة التجارية أو الوكالة، ورقم الترخيص الإعلاني للمؤثرين."
              },
              {
                "lead": "بيانات الربط الرسمي (OAuth APIs):",
                "text": "الإحصائيات العامة للحسابات المربوطة بموافقة المؤثر (معدل التفاعل، التوزيع الجغرافي، ونمو المتابعين خلال 15 يوماً)."
              },
              {
                "lead": "بيانات التنفيذ والمالية:",
                "text": "سجلات حضور الفروع بالباركود (QR)، تقارير الأثر، وبيانات التحويل البنكي لحسابات الضمان المالي."
              }
            ]
          },
          {
            "id": "sec-2",
            "code": "SECTION 02",
            "heading": "2. كيفية استخدام البيانات",
            "paragraphs": [
              "تُستخدم البيانات حصراً لتمكين العلامات التجارية والوكالات من البحث عن مؤثرين مرخصين عبر الفلترة المنطقية، وإدارة مواعيد زيارات الفروع، والتحقق من نشر التغطيات المتعاقد عليها، وصرف المستحقات المالية من حساب الضمان تلقائياً فور الاعتماد، وإصدار تقارير قياس الأثر."
            ]
          },
          {
            "id": "sec-3",
            "code": "SECTION 03",
            "heading": "3. الأرشفة الدائمة للستوري والريلز",
            "paragraphs": [
              "تقتصر ميزة الأرشفة الدائمة في ZMarketeer على التغطيات الإعلانية المرتبطة بحملات مفعّلة وموافق عليها مسبقاً من المؤثر. يتم حفظ نسخة التغطية وتاريخ نشرها في أرشيف الحملة لضمان حق المؤثر في إثبات التسليم وحق المعلن في المراجعة والاعتماد حتى بعد انتهاء مدة الـ 24 ساعة أو حذف المنشور. لا تقرأ المنصة أي رسائل خاصة أو محتوى غير مرتبط بالحملة."
            ]
          },
          {
            "id": "sec-4",
            "code": "SECTION 04",
            "heading": "4. مشاركة البيانات والأطراف الثالثة",
            "paragraphs": [
              "لا تبيع ZMarketeer ولا تؤجر بيانات المستخدمين لأي جهة تسويقية أو إعلانية. تقتصر مشاركة البيانات عند الضرورة على:"
            ],
            "bullets": [
              {
                "text": "مزودي خدمات الدفع والضمان المالي المرخصين لتنفيذ التحويلات المالية."
              },
              {
                "text": "واجهات الربط الرسمية للمنصات (Meta, TikTok, Snapchat, X, Google) وفق صلاحيات الوصول الممنوحة."
              },
              {
                "text": "الجهات التنظيمية أو القضائية المختصة متى ما طُلب ذلك بموجب نظام سارٍ."
              }
            ]
          },
          {
            "id": "sec-5",
            "code": "SECTION 05",
            "heading": "5. أمان البيانات والاحتفاظ بها",
            "inlineMonospace": {
              "before": "نطبق معايير تشفير متقدمة أثناء نقل البيانات (",
              "firstCode": "TLS 1.3",
              "between": ") وأثناء التخزين (",
              "secondCode": "AES-256",
              "after": ")، مع عزل مساحات عمل العلامات التجارية والوكالات. نحتفظ بالبيانات طوال مدة نشاط الحساب، وبالسجلات المالية والتعاقدية للمدة التي تفرضها الأنظمة الضريبية والتجارية المعمول بها."
            }
          },
          {
            "id": "sec-6",
            "code": "SECTION 06",
            "heading": "6. حقوقك والتحكم ببياناتك",
            "paragraphs": [
              "يحق لك في أي وقت الاطلاع على بياناتك المحفوظة، طلب تصحيحها أو تحديثها، إلغاء ربط أي حساب تواصل اجتماعي فوراً، أو تقديم طلب حذف نهائي للحساب والبيانات المرتبطة به، حيث يُنفذ الطلب خلال مدة أقصاها 72 ساعة عمل ما لم يمنع ذلك التزام نظامي أو مالي قائم."
            ]
          },
          {
            "id": "sec-7",
            "code": "SECTION 07",
            "heading": "7. التواصل مع مسؤول حماية البيانات",
            "paragraphs": [
              "لأي استفسارات تتعلق بسياسة الخصوصية أو لممارسة حقوق الوصول والحذف، يمكنك التواصل مباشرة مع فريق حماية البيانات:"
            ],
            "contactBox": {
              "emailLabel": "البريد المخصص للخصوصية",
              "email": "privacy@zmarketeer.com",
              "hqLabel": "المقر الرئيسي",
              "hqValue": "الرياض، المملكة العربية السعودية"
            }
          }
        ]
      }
    },
    "en": {
      "metaTitle": "Privacy Policy — ZMarketeer",
      "metaDescription": "Learn how ZMarketeer collects, processes, and safeguards brand, agency, and creator data across the platform.",
      "content": {
        "badge": "Legal & Compliance",
        "title": "Privacy Policy & Data Protection",
        "subtitle": "ZMarketeer is committed to protecting brand, agency, and creator data in accordance with the Personal Data Protection Law (PDPL) and official social platform API policies.",
        "lastUpdated": "Last Updated: December 14, 2026",
        "version": "VERSION 2.4",
        "complianceTag": "Meta & TikTok API Compliant",
        "tocHeading": "Table of Contents",
        "tocAriaLabel": "Privacy Policy Sections",
        "tocItems": [
          {
            "id": "sec-1",
            "num": "01",
            "label": "Data We Collect"
          },
          {
            "id": "sec-2",
            "num": "02",
            "label": "How We Use Data"
          },
          {
            "id": "sec-3",
            "num": "03",
            "label": "Permanent Story & Reel Archiving"
          },
          {
            "id": "sec-4",
            "num": "04",
            "label": "Data Sharing & Third Parties"
          },
          {
            "id": "sec-5",
            "num": "05",
            "label": "Security & Retention"
          },
          {
            "id": "sec-6",
            "num": "06",
            "label": "Your Rights & Data Deletion"
          },
          {
            "id": "sec-7",
            "num": "07",
            "label": "Data Protection Officer"
          }
        ],
        "sidebarCard": {
          "eyebrow": "DATA DELETION",
          "heading": "Request Data Deletion",
          "body": "You can revoke social OAuth permissions anytime in account settings, or request full deletion via email.",
          "email": "privacy@zmarketeer.com"
        },
        "sections": [
          {
            "id": "sec-1",
            "code": "SECTION 01",
            "heading": "1. Data We Collect",
            "paragraphs": [
              "We collect only the information required to operate campaign workflows and attribution between brands and creators:"
            ],
            "bullets": [
              {
                "lead": "Account & Identity Data:",
                "text": "Name, work email, mobile number, brand or agency name, and creator advertising license ID."
              },
              {
                "lead": "Official API Metrics (OAuth):",
                "text": "Public profile insights authorized by the creator (engagement rate, audience geography, and 15-day follower growth)."
              },
              {
                "lead": "Execution & Escrow Records:",
                "text": "Branch QR check-in logs, attribution reports, and bank payout details."
              }
            ]
          },
          {
            "id": "sec-2",
            "code": "SECTION 02",
            "heading": "2. How We Use Data",
            "paragraphs": [
              "Data is used strictly to enable brands and agencies to discover licensed creators across 8 filter axes, coordinate branch visits, verify contracted deliverables, release escrow payouts automatically, and generate attribution reports."
            ]
          },
          {
            "id": "sec-3",
            "code": "SECTION 03",
            "heading": "3. Permanent Story & Reel Archiving",
            "paragraphs": [
              "Permanent archiving applies exclusively to coverages tied to active, creator-accepted campaigns. A timestamped copy is stored in the campaign archive to protect the creator's delivery proof and the brand's review rights after 24 hours. ZMarketeer never reads private messages or unrelated personal posts."
            ]
          },
          {
            "id": "sec-4",
            "code": "SECTION 04",
            "heading": "4. Data Sharing & Third Parties",
            "paragraphs": [
              "ZMarketeer never sells or rents user data. Sharing is strictly limited to:"
            ],
            "bullets": [
              {
                "text": "Licensed payment and escrow providers to process creator payouts."
              },
              {
                "text": "Official social platform APIs (Meta, TikTok, Snapchat, X, Google) within granted OAuth scopes."
              },
              {
                "text": "Regulatory or judicial authorities when required by applicable law."
              }
            ]
          },
          {
            "id": "sec-5",
            "code": "SECTION 05",
            "heading": "5. Security & Retention",
            "inlineMonospace": {
              "before": "We enforce encryption in transit (",
              "firstCode": "TLS 1.3",
              "between": ") and at rest (",
              "secondCode": "AES-256",
              "after": "), with strict workspace isolation between brands and agencies. Financial and contractual records are retained as required by applicable tax and commercial regulations."
            }
          },
          {
            "id": "sec-6",
            "code": "SECTION 06",
            "heading": "6. Your Rights & Data Deletion",
            "paragraphs": [
              "You may access, correct, or update your personal data, revoke social OAuth connections immediately, or request permanent account deletion. Verified deletion requests are completed within 72 business hours unless prevented by an active financial or legal obligation."
            ]
          },
          {
            "id": "sec-7",
            "code": "SECTION 07",
            "heading": "7. Data Protection Officer",
            "paragraphs": [
              "For any privacy inquiries or to exercise access and deletion rights, contact our Data Protection team:"
            ],
            "contactBox": {
              "emailLabel": "Privacy Email",
              "email": "privacy@zmarketeer.com",
              "hqLabel": "Headquarters",
              "hqValue": "Riyadh, Saudi Arabia"
            }
          }
        ]
      }
    }
  },
  "terms": {
    "ar": {
      "metaTitle": "الشروط والأحكام — ZMarketeer",
      "metaDescription": "الشروط والأحكام المنظمة لاستخدام منصة ZMarketeer من قبل المعلنين والوكالات وصناع المحتوى.",
      "content": {
        "badge": "الوثائق القانونية والاتفاقيات",
        "title": "الشروط والأحكام واتفاقية الاستخدام",
        "subtitle": "تحكم هذه الشروط والأحكام استخدام منصة ZMarketeer من قِبل العلامات التجارية والوكالات والمؤثرين، وتنظم آلية التعاقد والضمان المالي وتنفيذ الحملات.",
        "lastUpdated": "آخر تحديث: 14 ديسمبر 2026",
        "version": "VERSION 2.4",
        "complianceTag": "خاضع لأنظمة المملكة العربية السعودية",
        "tocHeading": "محتويات الاتفاقية",
        "tocAriaLabel": "فهرس الشروط والأحكام",
        "tocItems": [
          {
            "id": "sec-1",
            "num": "01",
            "label": "قبول الشروط والأهلية"
          },
          {
            "id": "sec-2",
            "num": "02",
            "label": "نموذج العمل والعمولة الثابتة"
          },
          {
            "id": "sec-3",
            "num": "03",
            "label": "الضمان المالي وصرف المستحقات"
          },
          {
            "id": "sec-4",
            "num": "04",
            "label": "تنفيذ الحملات وباركود الحضور"
          },
          {
            "id": "sec-5",
            "num": "05",
            "label": "الأرشفة وحقوق الملكية الفكرية"
          },
          {
            "id": "sec-6",
            "num": "06",
            "label": "الإلغاء والتعديلات وحل النزاعات"
          },
          {
            "id": "sec-7",
            "num": "07",
            "label": "القانون الواجب التطبيق"
          }
        ],
        "sidebarCard": {
          "eyebrow": "LEGAL & COMPLIANCE",
          "heading": "الاستفسارات القانونية",
          "body": "للاستفسارات المتعلقة بالاتفاقيات المؤسسية أو مراجعة التراخيص والضمان المالي، تواصل مع الفريق القانوني.",
          "email": "legal@zmarketeer.com"
        },
        "sections": [
          {
            "id": "sec-1",
            "code": "CLAUSE 01",
            "heading": "1. قبول الشروط والأهلية",
            "paragraphs": [
              "يُعد إنشاء حساب أو استخدام خدمات ZMarketeer موافقة صريحة وملزمة على هذه الشروط والأحكام. ويشترط للتسجيل:"
            ],
            "bullets": [
              {
                "lead": "للعلامات التجارية والوكالات:",
                "text": "امتلاك سجل تجاري سارٍ وأهلية نظامية لإبرام العقود الإعلانية."
              },
              {
                "lead": "للمؤثرين وصناع المحتوى:",
                "text": "امتلاك ترخيص إعلاني سارٍ ومعتمد (مثل ترخيص «موثوق» في المملكة العربية السعودية) عند تنفيذ حملات تتطلب ذلك نظاماً."
              }
            ]
          },
          {
            "id": "sec-2",
            "code": "CLAUSE 02",
            "heading": "2. نموذج العمل والعمولة الثابتة",
            "paragraphs": [
              "تعمل ZMarketeer دون أي اشتراكات شهرية أو رسوم تأسيس. تُحتسب عمولة منصة ثابتة ومعلنة مسبقاً فقط عند توظيف المؤثر وقبوله دعوة الحملة، وتظهر تفاصيلها بوضوح في ملخص الفاتورة قبل تأكيد حجز الميزانية."
            ]
          },
          {
            "id": "sec-3",
            "code": "CLAUSE 03",
            "heading": "3. الضمان المالي (Escrow) وصرف المستحقات",
            "paragraphs": [
              "لحماية حقوق الطرفين، تمر جميع المعاملات المالية عبر حساب الضمان المالي في المنصة وفق الضوابط التالية:"
            ],
            "bullets": [
              {
                "text": "يلتزم المعلن بإيداع كامل مبلغ التعاقد في حساب الضمان فور قبول المؤثر للدعوة وقبل بدء التنفيذ."
              },
              {
                "text": "يُصرف المبلغ تلقائياً إلى محفظة المؤثر فور اعتماد المعلن للتغطية المؤرشفة، أو عند انتهاء مهلة المراجعة المحددة دون اعتراض مسبب."
              }
            ]
          },
          {
            "id": "sec-4",
            "code": "CLAUSE 04",
            "heading": "4. تنفيذ الحملات وباركود الحضور (QR)",
            "inlineMonospace": {
              "before": "في الحملات التي تتضمن زيارة فروع، يلتزم المؤثر بالحضور في الموعد المجدول ومسح باركود الحضور (",
              "firstCode": "QR Check-in",
              "after": ") لتوثيق الزيارة وتنفيذ المخرجات المتفق عليها. كما يلتزم المعلن بتهيئة الفرع لاستقبال المؤثر وفق تفاصيل الدعوة المعتمدة."
            }
          },
          {
            "id": "sec-5",
            "code": "CLAUSE 05",
            "heading": "5. الأرشفة وحقوق الملكية الفكرية",
            "paragraphs": [
              "يحتفظ المؤثر بملكية حقوقه الأدبية على المحتوى المنتج، ويمنح العلامة التجارية والمنصة حق أرشفة التغطيات المتعاقد عليها ضمن أرشيف الحملة الدائم واستخدامها في تقارير قياس الأثر، ما لم يُتفق كتابياً في تفاصيل الدعوة على حقوق استخدام إعلانية موسعة."
            ]
          },
          {
            "id": "sec-6",
            "code": "CLAUSE 06",
            "heading": "6. الإلغاء والتعديلات وحل النزاعات",
            "paragraphs": [
              "يحق للمعلن طلب تعديل التغطية بأسباب واضحة ومرتبطة ببنود الدعوة قبل الاعتماد النهائي. وفي حال تعذّر التنفيذ أو الإخلال الجوهري بالموعد أو المخرجات، تتولى لجنة المراجعة في ZMarketeer الفصل في النزاع استناداً إلى سجلات الأرشفة وباركود الحضور وإعادة المبالغ المستحقة وفق النتيجة."
            ]
          },
          {
            "id": "sec-7",
            "code": "CLAUSE 07",
            "heading": "7. القانون الواجب التطبيق",
            "paragraphs": [
              "تخضع هذه الشروط والأحكام وتُفسر وفق الأنظمة والقوانين المعمول بها في المملكة العربية السعودية، وتختص المحاكم المختصة في مدينة الرياض بالنظر في أي نزاع ينشأ عن تنفيذها أو تفسيرها."
            ]
          }
        ]
      }
    },
    "en": {
      "metaTitle": "Terms & Conditions — ZMarketeer",
      "metaDescription": "Read the terms and conditions governing the use of ZMarketeer by brands, agencies, and verified creators.",
      "content": {
        "badge": "Legal & Agreements",
        "title": "Terms & Conditions of Service",
        "subtitle": "These Terms & Conditions govern the use of ZMarketeer by brands, agencies, and creators, including contracting, escrow protection, and campaign execution.",
        "lastUpdated": "Last Updated: December 14, 2026",
        "version": "VERSION 2.4",
        "complianceTag": "Governed by KSA Law",
        "tocHeading": "Agreement Clauses",
        "tocAriaLabel": "Terms and Conditions Clauses",
        "tocItems": [
          {
            "id": "sec-1",
            "num": "01",
            "label": "Acceptance & Eligibility"
          },
          {
            "id": "sec-2",
            "num": "02",
            "label": "Flat-Fee Model"
          },
          {
            "id": "sec-3",
            "num": "03",
            "label": "Escrow & Payouts"
          },
          {
            "id": "sec-4",
            "num": "04",
            "label": "Campaigns & QR Check-in"
          },
          {
            "id": "sec-5",
            "num": "05",
            "label": "Archiving & IP Rights"
          },
          {
            "id": "sec-6",
            "num": "06",
            "label": "Revisions & Disputes"
          },
          {
            "id": "sec-7",
            "num": "07",
            "label": "Governing Law"
          }
        ],
        "sidebarCard": {
          "eyebrow": "LEGAL & COMPLIANCE",
          "heading": "Legal Inquiries",
          "body": "For enterprise agreements, licensing compliance, or escrow questions, reach out to our legal team.",
          "email": "legal@zmarketeer.com"
        },
        "sections": [
          {
            "id": "sec-1",
            "code": "CLAUSE 01",
            "heading": "1. Acceptance & Eligibility",
            "paragraphs": [
              "Creating an account or using ZMarketeer constitutes binding acceptance of these Terms. Eligibility requires:"
            ],
            "bullets": [
              {
                "lead": "Brands & Agencies:",
                "text": "A valid commercial registration and legal authority to contract advertising services."
              },
              {
                "lead": "Creators:",
                "text": "An active advertising license (such as Mawthooq in Saudi Arabia) where required by local regulations."
              }
            ]
          },
          {
            "id": "sec-2",
            "code": "CLAUSE 02",
            "heading": "2. Flat-Fee Model (No Subscriptions)",
            "paragraphs": [
              "ZMarketeer charges zero monthly subscriptions or setup fees. A transparent, flat platform commission applies only when a creator is hired and accepts a campaign invitation, clearly itemized prior to escrow funding."
            ]
          },
          {
            "id": "sec-3",
            "code": "CLAUSE 03",
            "heading": "3. Escrow Protection & Payouts",
            "paragraphs": [
              "To protect both parties, all campaign funds are held in ZMarketeer's escrow account:"
            ],
            "bullets": [
              {
                "text": "The brand deposits the full contract amount into escrow upon creator acceptance and before execution begins."
              },
              {
                "text": "Funds release automatically to the creator wallet upon coverage approval or expiration of the designated review window."
              }
            ]
          },
          {
            "id": "sec-4",
            "code": "CLAUSE 04",
            "heading": "4. Campaign Execution & QR Check-in",
            "inlineMonospace": {
              "before": "For branch-visit campaigns, creators must arrive at the scheduled slot, scan the branch ",
              "firstCode": "QR Check-in",
              "after": " pass, and publish the agreed deliverables. Brands must ensure branch staff are ready to welcome the creator per the approved brief."
            }
          },
          {
            "id": "sec-5",
            "code": "CLAUSE 05",
            "heading": "5. Archiving & Intellectual Property",
            "paragraphs": [
              "Creators retain moral rights to their original content while granting the brand and ZMarketeer a license to archive contracted coverages in the permanent campaign archive and attribution reports, unless broader paid-usage rights are explicitly agreed in the brief."
            ]
          },
          {
            "id": "sec-6",
            "code": "CLAUSE 06",
            "heading": "6. Cancellations, Revisions & Disputes",
            "paragraphs": [
              "Brands may request revisions with clear reasons tied to the brief prior to final approval. In cases of non-delivery or material breach, ZMarketeer's review committee resolves disputes using permanent archive logs and QR check-in timestamps, refunding or releasing escrow accordingly."
            ]
          },
          {
            "id": "sec-7",
            "code": "CLAUSE 07",
            "heading": "7. Governing Law",
            "paragraphs": [
              "These Terms & Conditions are governed by the laws of the Kingdom of Saudi Arabia, and the competent courts of Riyadh shall have exclusive jurisdiction over any dispute arising hereunder."
            ]
          }
        ]
      }
    }
  }
};

export const DEFAULT_CMS_NAVIGATION: CmsNavigationInput = {
  "header": [
    {
      "labelAr": "المميزات",
      "labelEn": "Features",
      "routeKey": null,
      "href": "#features",
      "sortOrder": 0,
      "enabled": true
    },
    {
      "labelAr": "كيف تعمل المنصة",
      "labelEn": "How It Works",
      "routeKey": "how-it-works",
      "href": null,
      "sortOrder": 1,
      "enabled": true
    },
    {
      "labelAr": "للمؤثرين",
      "labelEn": "For Creators",
      "routeKey": "influencers",
      "href": null,
      "sortOrder": 2,
      "enabled": true
    },
    {
      "labelAr": "تواصل معنا",
      "labelEn": "Contact",
      "routeKey": "contact",
      "href": null,
      "sortOrder": 3,
      "enabled": true
    }
  ],
  "footerPlatform": [
    {
      "labelAr": "المميزات",
      "labelEn": "Features",
      "routeKey": null,
      "href": "#features",
      "sortOrder": 0,
      "enabled": true
    },
    {
      "labelAr": "كيف تعمل",
      "labelEn": "How It Works",
      "routeKey": "how-it-works",
      "href": null,
      "sortOrder": 1,
      "enabled": true
    },
    {
      "labelAr": "للمؤثرين",
      "labelEn": "For Creators",
      "routeKey": "influencers",
      "href": null,
      "sortOrder": 2,
      "enabled": true
    },
    {
      "labelAr": "احجز جلسة",
      "labelEn": "Book a Demo",
      "routeKey": "contact",
      "href": null,
      "sortOrder": 3,
      "enabled": true
    }
  ],
  "footerLegal": [
    {
      "labelAr": "سياسة الخصوصية",
      "labelEn": "Privacy Policy",
      "routeKey": "privacy-policy",
      "href": null,
      "sortOrder": 0,
      "enabled": true
    },
    {
      "labelAr": "الشروط والأحكام",
      "labelEn": "Terms & Conditions",
      "routeKey": "terms",
      "href": null,
      "sortOrder": 1,
      "enabled": true
    },
    {
      "labelAr": "حذف البيانات",
      "labelEn": "Data Deletion",
      "routeKey": null,
      "href": "/privacy-policy#sec-6",
      "sortOrder": 2,
      "enabled": true
    }
  ]
};

export const DEFAULT_CMS_CONTACT_CHANNELS: CmsContactChannelInput[] = [
  {
    "labelAr": "المبيعات والشركات والوكالات",
    "labelEn": "Enterprise Sales & Agencies",
    "valueAr": "hello@zmarketeer.com",
    "valueEn": "hello@zmarketeer.com",
    "href": "mailto:hello@zmarketeer.com",
    "badgeAr": "رد خلال 4 ساعات",
    "badgeEn": "< 4h response",
    "badgeVariant": "PRIMARY",
    "sortOrder": 0,
    "enabled": true
  },
  {
    "labelAr": "دعم المؤثرين وتوثيق التراخيص",
    "labelEn": "Creator Support & Licensing",
    "valueAr": "creators@zmarketeer.com",
    "valueEn": "creators@zmarketeer.com",
    "href": "mailto:creators@zmarketeer.com",
    "badgeAr": "دعم التوثيق",
    "badgeEn": "Verification",
    "badgeVariant": "TINTED",
    "sortOrder": 1,
    "enabled": true
  },
  {
    "labelAr": "المقر الرئيسي",
    "labelEn": "Headquarters",
    "valueAr": "الرياض، المملكة العربية السعودية",
    "valueEn": "Riyadh, Saudi Arabia",
    "href": null,
    "badgeAr": "RUH • KSA",
    "badgeEn": "RUH • KSA",
    "badgeVariant": "MONO",
    "sortOrder": 2,
    "enabled": true
  }
];

export const DEFAULT_CMS_SITE_SETTINGS: CmsSiteSettingsInput = {
  "taglineAr": "منصة إدارة حملات المؤثرين وقياس الأثر للمعلنين والوكالات في منطقة الشرق الأوسط وشمال أفريقيا.",
  "taglineEn": "Enterprise influencer marketing and campaign attribution platform for brands and agencies across MENA.",
  "contactEmail": "hello@zmarketeer.com",
  "addressAr": "الرياض، المملكة العربية السعودية",
  "addressEn": "Riyadh, Saudi Arabia",
  "copyrightAr": "© 2026 ZMarketeer. جميع الحقوق محفوظة.",
  "copyrightEn": "© 2026 ZMarketeer. All rights reserved."
};
