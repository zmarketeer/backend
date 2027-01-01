import { z } from 'zod';

export const PAGE_KEYS = [
  'home',
  'how-it-works',
  'influencers',
  'contact',
  'privacy-policy',
  'terms',
] as const;

export type PageKey = (typeof PAGE_KEYS)[number];

export const CMS_LOCALES = ['ar', 'en'] as const;
export type CmsLocale = (typeof CMS_LOCALES)[number];

export const pageKeySchema = z.enum(PAGE_KEYS);
export const localeSchema = z.enum(CMS_LOCALES);

const nonEmpty = () => z.string().trim().min(1);

const finalCtaSchema = z.object({
  heading: nonEmpty(),
  subtitle: nonEmpty(),
  primaryLabel: nonEmpty(),
  secondaryLabel: nonEmpty(),
});

// ---------------------------------------------------------------------------
// Per-page content schemas (mirror website/content/*.ts interfaces)
// ---------------------------------------------------------------------------

const homeSchema = z.object({
  hero: z.object({
    badge: nonEmpty(),
    title: nonEmpty(),
    subtitle: nonEmpty(),
    primaryCta: nonEmpty(),
    secondaryCta: nonEmpty(),
    trustNote: nonEmpty(),
    filterPills: z.object({
      verified: nonEmpty(),
      engagement: nonEmpty(),
      city: nonEmpty(),
      niche: nonEmpty(),
    }),
    dashboard: z.object({
      brandInitial: nonEmpty(),
      campaignTitle: nonEmpty(),
      campaignMeta: nonEmpty(),
      activeBadge: nonEmpty(),
      kpis: z.array(z.object({ label: nonEmpty(), value: nonEmpty(), highlight: z.boolean().optional() })).min(1),
      tableHeaders: z.object({ creator: nonEmpty(), platform: nonEmpty(), status: nonEmpty() }),
      rows: z.array(z.object({
        initial: nonEmpty(),
        name: nonEmpty(),
        meta: nonEmpty(),
        platform: nonEmpty(),
        status: nonEmpty(),
        avatarClass: nonEmpty(),
        statusClass: nonEmpty(),
      })).min(1),
      impactLabel: nonEmpty(),
      impactDelta: nonEmpty(),
      storyArchived: nonEmpty(),
      branchConfirmed: nonEmpty(),
    }),
  }),
  platformsStrip: z.object({
    ariaLabel: nonEmpty(),
    lead: nonEmpty(),
  }),
  features: z.object({
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    filterCard: z.object({
      title: nonEmpty(),
      description: nonEmpty(),
      engagementLabel: nonEmpty(),
      greaterThan: nonEmpty(),
      cityLabel: nonEmpty(),
      equals: nonEmpty(),
      cityAll: nonEmpty(),
      cityRiyadh: nonEmpty(),
      cityJeddah: nonEmpty(),
      cityCycleTitle: nonEmpty(),
      licenseLabel: nonEmpty(),
      creators: z.array(z.object({
        id: nonEmpty(),
        initial: nonEmpty(),
        name: nonEmpty(),
        subtitle: nonEmpty(),
        city: z.enum(['riyadh', 'jeddah']),
        engagement: nonEmpty(),
        followers: nonEmpty(),
        badgeClass: nonEmpty(),
      })).min(1),
    }),
    workspaceCard: z.object({
      title: nonEmpty(),
      description: nonEmpty(),
      scheduleLabel: nonEmpty(),
      qrAriaLabel: nonEmpty(),
      workspaces: z.array(z.object({
        initial: nonEmpty(),
        name: nonEmpty(),
        branch: nonEmpty(),
        schedule: nonEmpty(),
      })).min(1),
    }),
    archiveCard: z.object({ title: nonEmpty(), description: nonEmpty() }),
    impactCard: z.object({
      title: nonEmpty(),
      description: nonEmpty(),
      followersLabel: nonEmpty(),
      clicksLabel: nonEmpty(),
      clicksValue: nonEmpty(),
      promoLabel: nonEmpty(),
      promoValue: nonEmpty(),
      chartLabel: nonEmpty(),
      chartPeak: nonEmpty(),
    }),
  }),
  workflow: z.object({
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    exploreLink: nonEmpty(),
    steps: z.array(z.object({
      num: nonEmpty(),
      title: nonEmpty(),
      description: nonEmpty(),
      active: z.boolean(),
    })).min(1),
    transparencyLead: nonEmpty(),
    transparencyBody: nonEmpty(),
  }),
  creatorSpotlight: z.object({
    badge: nonEmpty(),
    heading: nonEmpty(),
    bullets: z.array(nonEmpty()).min(1),
    ctaLabel: nonEmpty(),
    phone: z.object({
      verifiedBadge: nonEmpty(),
      walletLabel: nonEmpty(),
      walletAmount: nonEmpty(),
      inviteBadge: nonEmpty(),
      inviteAmount: nonEmpty(),
      inviteVenue: nonEmpty(),
      inviteDeliverables: nonEmpty(),
      qrLabel: nonEmpty(),
    }),
  }),
  faq: z.object({
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    items: z.array(z.object({ question: nonEmpty(), answer: nonEmpty() })).min(1),
  }),
  finalCta: finalCtaSchema,
});

const howItWorksSchema = z.object({
  hero: z.object({
    badge: nonEmpty(),
    title: nonEmpty(),
    subtitle: nonEmpty(),
    primaryCta: nonEmpty(),
    secondaryCta: nonEmpty(),
  }),
  stage1: z.object({
    eyebrow: nonEmpty(),
    title: nonEmpty(),
    description: nonEmpty(),
    bullets: z.array(nonEmpty()).min(1),
    filterEngagement: nonEmpty(),
    filterCity: nonEmpty(),
    filterLicense: nonEmpty(),
    creators: z.array(z.object({
      initial: nonEmpty(),
      name: nonEmpty(),
      subtitle: nonEmpty(),
      engagement: nonEmpty(),
      followers: nonEmpty(),
      badgeClass: nonEmpty(),
    })).min(1),
  }),
  stage2: z.object({
    eyebrow: nonEmpty(),
    title: nonEmpty(),
    description: nonEmpty(),
    bullets: z.array(nonEmpty()).min(1),
    brandInitial: nonEmpty(),
    brandBranch: nonEmpty(),
    visitBadge: nonEmpty(),
    passLabel: nonEmpty(),
    passTime: nonEmpty(),
    deliverables: nonEmpty(),
    passCode: nonEmpty(),
  }),
  stage3: z.object({
    eyebrow: nonEmpty(),
    title: nonEmpty(),
    description: nonEmpty(),
  }),
  stage4: z.object({
    eyebrow: nonEmpty(),
    title: nonEmpty(),
    description: nonEmpty(),
    payoutBanner: nonEmpty(),
    payoutAmount: nonEmpty(),
    followersLabel: nonEmpty(),
    clicksLabel: nonEmpty(),
    clicksValue: nonEmpty(),
    promoLabel: nonEmpty(),
    promoValue: nonEmpty(),
  }),
  comparison: z.object({
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    brands: z.object({ badge: nonEmpty(), title: nonEmpty(), bullets: z.array(nonEmpty()).min(1) }),
    creators: z.object({ badge: nonEmpty(), title: nonEmpty(), bullets: z.array(nonEmpty()).min(1) }),
  }),
  finalCta: finalCtaSchema,
});

const influencersSchema = z.object({
  hero: z.object({
    badge: nonEmpty(),
    title: nonEmpty(),
    subtitle: nonEmpty(),
    primaryCta: nonEmpty(),
    secondaryCta: nonEmpty(),
    footnote: nonEmpty(),
  }),
  inviteCard: z.object({
    initial: nonEmpty(),
    name: nonEmpty(),
    handle: nonEmpty(),
    licenseBadge: nonEmpty(),
    escrowBalanceLabel: nonEmpty(),
    escrowBalanceInitial: nonEmpty(),
    escrowBalanceAccepted: nonEmpty(),
    activeCampaignsLabel: nonEmpty(),
    activeCampaignsInitial: nonEmpty(),
    activeCampaignsAccepted: nonEmpty(),
    autoPayoutLabel: nonEmpty(),
    autoPayoutStatus: nonEmpty(),
    inviteBadgeNew: nonEmpty(),
    inviteBadgeAccepted: nonEmpty(),
    brandTitle: nonEmpty(),
    fee: nonEmpty(),
    deliverablesLabel: nonEmpty(),
    deliverablesValue: nonEmpty(),
    scheduleLabel: nonEmpty(),
    scheduleValue: nonEmpty(),
    budgetLabel: nonEmpty(),
    budgetValue: nonEmpty(),
    briefText: nonEmpty(),
    inviteMeta: nonEmpty(),
    showBriefLabel: nonEmpty(),
    hideBriefLabel: nonEmpty(),
    acceptLabel: nonEmpty(),
    acceptedLabel: nonEmpty(),
  }),
  advantage: z.object({
    eyebrowSecondary: nonEmpty(),
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    escrowCard: z.object({
      title: nonEmpty(),
      description: nonEmpty(),
      header: nonEmpty(),
      lockedAmount: nonEmpty(),
      milestones: z.array(z.object({
        code: nonEmpty(),
        label: nonEmpty(),
        state: z.enum(['done', 'active', 'pending']),
      })).min(1),
    }),
    archiveCard: z.object({
      badge: nonEmpty(),
      title: nonEmpty(),
      description: nonEmpty(),
      mediaLabel: nonEmpty(),
      statusBadge: nonEmpty(),
      archiveId: nonEmpty(),
      timestamp: nonEmpty(),
    }),
    mediaKitCard: z.object({
      title: nonEmpty(),
      description: nonEmpty(),
      growthLabel: nonEmpty(),
      growthValue: nonEmpty(),
      engagementLabel: nonEmpty(),
      engagementValue: nonEmpty(),
      primaryCity: nonEmpty(),
      primaryCityShare: nonEmpty(),
      secondaryCity: nonEmpty(),
      secondaryCityShare: nonEmpty(),
    }),
    qrCard: z.object({
      title: nonEmpty(),
      description: nonEmpty(),
      upcomingBadge: nonEmpty(),
      upcomingVenue: nonEmpty(),
      upcomingTime: nonEmpty(),
      confirmedBadge: nonEmpty(),
      confirmedVenue: nonEmpty(),
      confirmedTime: nonEmpty(),
    }),
  }),
  onboarding: z.object({
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    steps: z.array(z.object({ code: nonEmpty(), title: nonEmpty(), description: nonEmpty() })).min(1),
  }),
  finalCta: finalCtaSchema,
});

/**
 * Contact page copy intentionally excludes `channels` — contact channels live solely in
 * `cms_contact_channels` and are served through `/v1/public/content/site`.
 */
const contactSchema = z.object({
  badge: nonEmpty(),
  title: nonEmpty(),
  subtitle: nonEmpty(),
  demoCard: z.object({
    eyebrow: nonEmpty(),
    badge: nonEmpty(),
    heading: nonEmpty(),
    bullets: z.array(nonEmpty()).min(1),
  }),
  form: z.object({
    heading: nonEmpty(),
    subtitle: nonEmpty(),
    code: nonEmpty(),
    tablistAriaLabel: nonEmpty(),
    tabs: z.array(z.object({ id: z.enum(['demo', 'enterprise', 'creator']), label: nonEmpty() })).min(1),
    fullNameLabel: nonEmpty(),
    fullNamePlaceholder: nonEmpty(),
    fullNameError: nonEmpty(),
    emailLabel: nonEmpty(),
    emailError: nonEmpty(),
    companyLabelBrand: nonEmpty(),
    companyLabelCreator: nonEmpty(),
    companyPlaceholderBrand: nonEmpty(),
    companyPlaceholderCreator: nonEmpty(),
    phoneLabel: nonEmpty(),
    scaleLabel: nonEmpty(),
    scaleOptions: z.array(z.object({ value: nonEmpty(), label: nonEmpty() })).min(1),
    cityLabel: nonEmpty(),
    cityPlaceholder: nonEmpty(),
    messageLabel: nonEmpty(),
    messagePlaceholder: nonEmpty(),
    successMessage: nonEmpty(),
    submitIdle: nonEmpty(),
    submitBusy: nonEmpty(),
    footnote: nonEmpty(),
  }),
  slaCards: z.array(z.object({ code: nonEmpty(), metric: nonEmpty(), description: nonEmpty() })).min(1),
});

const legalDocumentBaseSchema = z.object({
  badge: nonEmpty(),
  title: nonEmpty(),
  subtitle: nonEmpty(),
  lastUpdated: nonEmpty(),
  version: nonEmpty(),
  complianceTag: nonEmpty(),
  tocHeading: nonEmpty(),
  tocAriaLabel: nonEmpty(),
  tocItems: z.array(z.object({ id: nonEmpty(), num: nonEmpty(), label: nonEmpty() })).min(1),
  sidebarCard: z.object({
    eyebrow: nonEmpty(),
    heading: nonEmpty(),
    body: nonEmpty(),
    email: z.string().trim().email(),
  }),
  sections: z.array(z.object({
    id: nonEmpty(),
    code: nonEmpty(),
    heading: nonEmpty(),
    paragraphs: z.array(nonEmpty()).optional(),
    bullets: z.array(z.object({ lead: nonEmpty().optional(), text: nonEmpty() })).optional(),
    inlineMonospace: z.object({
      before: nonEmpty(),
      firstCode: nonEmpty(),
      between: nonEmpty().optional(),
      secondCode: nonEmpty().optional(),
      after: nonEmpty(),
    }).optional(),
    contactBox: z.object({
      emailLabel: nonEmpty(),
      email: z.string().trim().email(),
      hqLabel: nonEmpty(),
      hqValue: nonEmpty(),
    }).optional(),
  })).min(1),
});

function hasUniqueSectionIds(doc: z.infer<typeof legalDocumentBaseSchema>): boolean {
  const ids = doc.sections.map((section) => section.id);
  return new Set(ids).size === ids.length;
}

const termsSchema = legalDocumentBaseSchema.refine(hasUniqueSectionIds, {
  message: 'Legal document section ids must be unique',
  path: ['sections'],
});

const privacyPolicySchema = legalDocumentBaseSchema
  .refine(hasUniqueSectionIds, {
    message: 'Legal document section ids must be unique',
    path: ['sections'],
  })
  .refine((doc) => doc.sections.some((section) => section.id === 'sec-6'), {
    message: 'Privacy policy must include section id "sec-6" for the footer data-deletion anchor',
    path: ['sections'],
  });

export const PAGE_SCHEMAS: Record<PageKey, z.ZodType> = {
  home: homeSchema,
  'how-it-works': howItWorksSchema,
  influencers: influencersSchema,
  contact: contactSchema,
  'privacy-policy': privacyPolicySchema,
  terms: termsSchema,
};

export function pageDraftSchemaFor(pageKey: PageKey) {
  return z.object({
    metaTitle: z.string().trim().min(1).max(200),
    metaDescription: z.string().trim().min(1).max(500),
    content: PAGE_SCHEMAS[pageKey],
  });
}

export const pageDraftBodySchema = z.object({
  metaTitle: z.string().trim().min(1).max(200),
  metaDescription: z.string().trim().min(1).max(500),
  content: z.unknown(),
});

// ---------------------------------------------------------------------------
// Chrome schemas: navigation, contact channels, site settings
// ---------------------------------------------------------------------------

const MENU_HREF_PATTERN = /^(#|\/|https:\/\/)/;
const CHANNEL_HREF_PATTERN = /^(https:\/\/|mailto:|tel:)/i;

export const menuItemSchema = z.object({
  labelAr: nonEmpty().max(120),
  labelEn: nonEmpty().max(120),
  routeKey: pageKeySchema.nullable(),
  href: z.string().trim().regex(MENU_HREF_PATTERN, 'Href must start with #, /, or https://').nullable(),
  sortOrder: z.number().int().min(0),
  enabled: z.boolean(),
}).refine((item) => (item.routeKey === null) !== (item.href === null), {
  message: 'Exactly one of routeKey or href must be set',
});

export type CmsMenuItemInput = z.infer<typeof menuItemSchema>;

export const navigationSchema = z.object({
  header: z.array(menuItemSchema).max(20),
  footerPlatform: z.array(menuItemSchema).max(20),
  footerLegal: z.array(menuItemSchema).max(20),
});

export type CmsNavigationInput = z.infer<typeof navigationSchema>;

export const badgeVariantSchema = z.enum(['PRIMARY', 'TINTED', 'MONO']);
export type CmsBadgeVariant = z.infer<typeof badgeVariantSchema>;

export const contactChannelSchema = z.object({
  labelAr: nonEmpty().max(160),
  labelEn: nonEmpty().max(160),
  valueAr: nonEmpty().max(240),
  valueEn: nonEmpty().max(240),
  href: z
    .string()
    .trim()
    .refine((value) => CHANNEL_HREF_PATTERN.test(value), {
      message: 'Contact channel href must use https://, mailto:, or tel:',
    })
    .nullable(),
  badgeAr: nonEmpty().max(80),
  badgeEn: nonEmpty().max(80),
  badgeVariant: badgeVariantSchema,
  sortOrder: z.number().int().min(0),
  enabled: z.boolean(),
});

export type CmsContactChannelInput = z.infer<typeof contactChannelSchema>;

export const contactChannelsUpdateSchema = z.object({
  channels: z.array(contactChannelSchema).max(12),
});

export const siteSettingsSchema = z.object({
  taglineAr: nonEmpty().max(400),
  taglineEn: nonEmpty().max(400),
  contactEmail: z.string().trim().email().max(200),
  addressAr: nonEmpty().max(240),
  addressEn: nonEmpty().max(240),
  copyrightAr: nonEmpty().max(240),
  copyrightEn: nonEmpty().max(240),
});

export type CmsSiteSettingsInput = z.infer<typeof siteSettingsSchema>;

// ---------------------------------------------------------------------------
// Explicit API response schemas (whitelisted projections for @ZodApi)
// ---------------------------------------------------------------------------

export const cmsPageDocumentSchema = z.object({
  metaTitle: z.string(),
  metaDescription: z.string(),
  content: z.unknown(),
});

export const cmsPageSummarySchema = z.object({
  pageKey: pageKeySchema,
  locale: localeSchema,
  seeded: z.boolean(),
  hasUnpublishedChanges: z.boolean(),
  draftUpdatedAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
});

export const cmsPageDetailSchema = z.object({
  pageKey: pageKeySchema,
  locale: localeSchema,
  draft: cmsPageDocumentSchema,
  published: cmsPageDocumentSchema.nullable(),
  hasUnpublishedChanges: z.boolean(),
  draftUpdatedAt: z.string(),
  publishedAt: z.string().nullable(),
});

export const adminContactResponseSchema = z.object({
  channels: z.array(contactChannelSchema),
  site: siteSettingsSchema,
});

export const publicLocaleQuerySchema = z.object({
  locale: localeSchema,
});

export const publicPageResponseSchema = z.object({
  pageKey: pageKeySchema,
  locale: localeSchema,
  metaTitle: z.string(),
  metaDescription: z.string(),
  content: z.unknown(),
  /**
   * The version of the published text, computed by the server, or null when the document carries none.
   *
   * It is here so a client does not have to parse the document to find it: the acceptance route compares what a
   * screen sends against the published version, and two codebases reading a nested shape agree only by convention
   * until one of them is edited. One field the server computed, one place that knows where it lives.
   */
  version: z.string().nullable(),
  publishedAt: z.string(),
});

export const publicMenuItemSchema = z.object({
  label: z.string(),
  routeKey: pageKeySchema.nullable(),
  href: z.string().nullable(),
  sortOrder: z.number().int(),
});

export const publicContactChannelSchema = z.object({
  label: z.string(),
  value: z.string(),
  href: z.string().nullable(),
  badge: z.string(),
  badgeVariant: z.enum(['primary', 'tinted', 'mono']),
  sortOrder: z.number().int(),
});

export const publicSiteResponseSchema = z.object({
  locale: localeSchema,
  site: z.object({
    tagline: z.string(),
    contactEmail: z.string(),
    address: z.string(),
    copyright: z.string(),
  }),
  navigation: z.object({
    header: z.array(publicMenuItemSchema),
    footerPlatform: z.array(publicMenuItemSchema),
    footerLegal: z.array(publicMenuItemSchema),
  }),
  contactChannels: z.array(publicContactChannelSchema),
});
