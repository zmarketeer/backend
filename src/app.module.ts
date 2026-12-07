import { DynamicModule, Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { DB, type Db } from './db/db.js';
import { loadConfig } from './config.js';
import { AuthController } from './modules/auth/auth.controller.js';
import { AuthService } from './modules/auth/auth.service.js';
import { JwtAuthGuard } from './modules/auth/jwt-auth.guard.js';
import { BrandWorkspaceGuard } from './modules/brands/brand-workspace.guard.js';
import { BrandsController } from './modules/brands/brands.controller.js';
import { BrandsService } from './modules/brands/brands.service.js';
import { HealthController } from './modules/health/health.controller.js';

@Global()
@Module({})
export class DbModule {
  static forRoot(db: Db): DynamicModule {
    return { module: DbModule, providers: [{ provide: DB, useValue: db }], exports: [DB] };
  }
}

@Module({})
export class AppModule {
  static forRoot(db: Db): DynamicModule {
    return {
      module: AppModule,
      imports: [DbModule.forRoot(db), JwtModule.register({ global: true, secret: loadConfig().JWT_SECRET })],
      controllers: [HealthController, AuthController, BrandsController],
      providers: [AuthService, BrandsService, BrandWorkspaceGuard, { provide: APP_GUARD, useClass: JwtAuthGuard }],
    };
  }
}
