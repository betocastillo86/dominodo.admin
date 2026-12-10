import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { TablerIconComponent } from 'angular-tabler-icons';
import { ChatChoiceResponse } from '../data-access/chat-simulation.models';

/**
 * The choices Domi offered under one bubble (Domi ADR-0016 §12). When WhatsApp would render them
 * as quick-reply buttons (`interactive`), they are buttons here too and a tap is emitted; when it
 * would print them as text, they are shown for the operator but cannot be tapped — a resident
 * would have to type the answer, and the simulator must not offer a path WhatsApp does not.
 */
@Component({
  selector: 'app-chat-choices',
  standalone: true,
  imports: [TablerIconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './chat-choices.component.html',
  styleUrl: './chat-choices.component.scss',
})
export class ChatChoicesComponent {
  readonly choices = input.required<ChatChoiceResponse[]>();
  readonly interactive = input.required<boolean>();
  readonly disabled = input(false);

  readonly tapped = output<ChatChoiceResponse>();
}
