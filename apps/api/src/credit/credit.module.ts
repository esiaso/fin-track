import { Module } from '@nestjs/common';
import { CreditController } from './credit.controller';
import { CreditService } from './credit.service';
import { LettersService } from './letters.service';
import { PlansService } from './plans.service';
import { MailerService } from './mailer.service';

@Module({ controllers: [CreditController], providers: [CreditService, LettersService, PlansService, MailerService], exports: [CreditService, LettersService, PlansService, MailerService] })
export class CreditModule {}
