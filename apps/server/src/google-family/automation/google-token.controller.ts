import { Body, Controller, Get, Header, Param, Post } from "@nestjs/common";
import { IsEmail, IsIn, IsOptional, IsString, MaxLength } from "class-validator";
import { Throttle } from "@nestjs/throttler";
import { Roles } from "../../shared/auth/roles.decorator";
import { Permissions } from "../../shared/auth/permissions.decorator";
import { GoogleTokenService } from "./google-token.service";

export class StartGoogleTokenDto {
  @IsEmail() @MaxLength(254) email!: string;
  @IsString() @MaxLength(1024) password!: string;
  @IsOptional() @IsEmail() recoveryEmail?: string;
  @IsOptional() @IsString() @MaxLength(256) totpSecret?: string;
  @IsOptional() @IsString() @MaxLength(100) profileId?: string;
  @IsIn(["antigravity", "custom"]) oauthProfile!: "antigravity" | "custom";
}

@Controller("console/google-tokens")
@Roles("ADMIN", "OPERATIONS")
@Permissions("agent_service")
export class GoogleTokenController {
  constructor(private readonly tokens: GoogleTokenService) {}

  @Get("config")
  @Header("Cache-Control", "no-store")
  config() { return this.tokens.config(); }

  @Post("start")
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  start(@Body() dto: StartGoogleTokenDto) { return this.tokens.start(dto); }

  @Get(":taskId")
  @Header("Cache-Control", "no-store")
  status(@Param("taskId") taskId: string) { return this.tokens.status(taskId); }

  @Post(":taskId/refresh")
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  refresh(@Param("taskId") taskId: string) { return this.tokens.refresh(taskId); }
}
