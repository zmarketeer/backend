import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/jwt-auth.guard.js';
import { CountriesService } from './countries.service.js';

@ApiTags('public')
@Controller('v1/public')
export class CountriesController {
  constructor(private readonly countries: CountriesService) {}

  @Public() @Get('countries')
  list() {
    return this.countries.listEnabled();
  }

  @Public() @Get('currencies')
  async currencies() {
    return { currencies: await this.countries.currencies() };
  }
}
