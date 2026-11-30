import { Body, Controller, Get, Header, Param, Post } from "@nestjs/common";
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsEmail, IsIn, IsOptional, IsString, MaxLength } from "class-validator";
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
  @IsIn(["antigravity", "custom", "chrome-dice"]) oauthProfile!: "antigravity" | "custom" | "chrome-dice";
}

export class ExportGoogleTokenDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ArrayUnique()
  @IsString({ each: true }) @MaxLength(100, { each: true }) taskIds!: string[];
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

  @Post("export")
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  export(@Body() dto: ExportGoogleTokenDto) { return this.tokens.export(dto.taskIds); }

  @Get(":taskId")
  @Header("Cache-Control", "no-store")
  status(@Param("taskId") taskId: string) { return this.tokens.status(taskId); }

  @Post(":taskId/refresh")
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  refresh(@Param("taskId") taskId: string) { return this.tokens.refresh(taskId); }
}
