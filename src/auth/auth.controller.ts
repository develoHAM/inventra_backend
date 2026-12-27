import { Body, Controller, Get, Ip, Post } from '@nestjs/common';
import { Public } from './decorators/public.decorator';
import { AuthService } from './auth.service';
import { CurrentProfile } from './decorators/current-profile.decorator';
import { CurrentAccount } from './decorators/current-account.decorator';
import { AccountRoute } from './decorators/account-route.decorator';
import type { AuthProfile } from './types/auth-profile';
import type { AuthAccount } from './types/auth-account';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { LogoutDto } from './dto/logout.dto';
import { SwitchProfileDto } from './dto/switch-profile.dto';
import { SignupDto } from './dto/signup.dto';

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  // The sign-in only (no company yet): a session with profile null.
  @Public()
  @Post('signup')
  signup(@Body() dto: SignupDto) {
    return this.authService.signup(dto);
  }

  // request.profile is undefined when no company is open
  @AccountRoute()
  @Get('me')
  me(
    @CurrentAccount() account: AuthAccount,
    @CurrentProfile() profile: AuthProfile | undefined,
  ) {
    return this.authService.me(account, profile ?? null);
  }

  @Public()
  @Post('login')
  async login(@Body() dto: LoginDto, @Ip() ip: string) {
    return await this.authService.login(dto, ip);
  }

  @Public()
  @Post('refresh')
  refresh(@Body() dto: RefreshDto) {
    return this.authService.refresh(dto);
  }

  @AccountRoute()
  @Post('logout')
  logout(@CurrentAccount() account: AuthAccount, @Body() dto: LogoutDto) {
    return this.authService.logout(account.accountId, dto);
  }

  // Open another of the caller's companies (from the login's `companies`).
  @AccountRoute()
  @Post('switch')
  switchProfile(
    @CurrentAccount() account: AuthAccount,
    @Body() dto: SwitchProfileDto,
  ) {
    return this.authService.switchProfile(account, dto);
  }
}
