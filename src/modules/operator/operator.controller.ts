import { UserCtx, type UserContext } from '../account/auth/decorators/user-context.decorator';
import { checkedObject, matchRequest, validOperatorId } from './matchRequest';
import { OperatorMatchService } from './operator-match.service';
import { optionsRequest, placementRequest } from './placement';
import { checkInRequest } from './checkInRequest';
import { scoreRequest } from './scoreRequest';
import { streamChanges } from './changes';
import { callRequest } from './dispatch';
import type { Response } from 'express';
import {
  Body,
  BadRequestException,
  CanActivate,
  Controller,
  Header,
  HttpCode,
  Injectable,
  NotFoundException,
  Post,
  UseGuards,
  Res,
} from '@nestjs/common';

@Injectable()
export class OperatorMatchEnabled implements CanActivate {
  canActivate(): boolean {
    if (process.env.OPERATOR_MATCH_ENABLED !== 'true') throw new NotFoundException();
    return true;
  }
}
@Controller('operator')
@UseGuards(OperatorMatchEnabled)
export class OperatorController {
  constructor(private readonly matches: OperatorMatchService) {}

  @Post('changes')
  changes(@Body() body: unknown, @Res() res: Response, @UserCtx() user?: UserContext) {
    const { tournamentId } = checkedObject(body, ['tournamentId']);
    if (!validOperatorId(tournamentId)) throw new BadRequestException();
    return streamChanges(res, tournamentId, user?.userId ?? '', async () => {
      const result = await this.matches.catalogueAccess([tournamentId], user);
      return result.tournamentIds.includes(tournamentId);
    });
  }

  @Post('catalogue-access')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  catalogue(@Body() body: unknown, @UserCtx() user?: UserContext) {
    const { tournamentIds } = checkedObject(body, ['tournamentIds']);
    if (!Array.isArray(tournamentIds) || tournamentIds.length > 101 || !tournamentIds.every(validOperatorId))
      throw new BadRequestException('Invalid tournament identifiers');
    return this.matches.catalogueAccess([...new Set<string>(tournamentIds)], user);
  }

  @Post('match')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  match(@Body() body: unknown, @UserCtx() user?: UserContext) {
    return this.matches.read(matchRequest(body), user);
  }

  @Post('placement-options')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  options(@Body() body: unknown, @UserCtx() user?: UserContext) {
    return this.matches.placementOptions(optionsRequest(body), user);
  }

  @Post('call')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  call(@Body() body: unknown, @UserCtx() user?: UserContext) {
    return this.matches.call(callRequest(body), user);
  }

  @Post('place')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  place(@Body() body: unknown, @UserCtx() user?: UserContext) {
    return this.matches.place(placementRequest(body), user);
  }

  @Post('check-in')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  checkIn(@Body() body: unknown, @UserCtx() user?: UserContext) {
    return this.matches.checkIn(checkInRequest(body), user);
  }

  @Post('score')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  score(@Body() body: unknown, @UserCtx() user?: UserContext) {
    return this.matches.score(scoreRequest(body), user);
  }
}
