import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { CategoriesService, type CategoryPatch } from './categories.service.js';

const categoryRow = z.object({
  code: z.string(),
  titleAr: z.string(),
  titleEn: z.string(),
  parentCode: z.string().nullable(),
  sortOrder: z.number(),
  isActive: z.boolean(),
  // How many influencers carry this category, counted from the jsonb array on each profile. The console's
  // الاستخدام column cannot be computed there without pulling every influencer, so it comes from here.
  usageCount: z.number().int(),
});

/** A code is what every campaign and profile stores, so it is written once and in one shape. */
const codeField = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .regex(/^[A-Z][A-Z0-9_]*$/, 'Use capitals, digits and underscores, starting with a letter');

const createCategorySchema = z.object({
  code: codeField,
  titleAr: z.string().trim().min(1, 'The Arabic title is required'),
  titleEn: z.string().trim().min(1, 'The English title is required'),
  parentCode: codeField.nullable().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  isActive: z.boolean().optional(),
});

const patchCategorySchema = z.object({
  // Present in the schema so the service can refuse it by name: a generic "unrecognized key" would not tell
  // an operator why the code cannot move.
  code: z.string().optional(),
  titleAr: z.string().trim().min(1, 'The Arabic title is required').optional(),
  titleEn: z.string().trim().min(1, 'The English title is required').optional(),
  parentCode: codeField.nullable().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  isActive: z.boolean().optional(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/categories')
export class AdminCategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @ZodApi({ summary: 'Every category, retired ones included, with how many influencers carry each', response: z.object({ items: z.array(categoryRow) }) })
  @Get()
  async list() {
    return { items: await this.categories.allWithUsage() };
  }

  @ZodApi({ summary: 'Add a category, with both titles', body: createCategorySchema, response: categoryRow })
  @Post()
  create(@Body(new ZodPipe(createCategorySchema)) body: z.infer<typeof createCategorySchema>) {
    return this.categories.create(body);
  }

  @ZodApi({
    summary: "Change a category's titles, parent, order, or whether it is offered",
    body: patchCategorySchema,
    response: categoryRow,
  })
  @Patch(':code')
  patch(@Param('code') code: string, @Body(new ZodPipe(patchCategorySchema)) body: CategoryPatch) {
    return this.categories.patch(code, body);
  }
}
