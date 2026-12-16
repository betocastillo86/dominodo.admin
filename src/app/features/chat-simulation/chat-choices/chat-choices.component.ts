import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { TablerIconComponent } from 'angular-tabler-icons';
import { ChatChoiceResponse } from '../data-access/chat-simulation.models';

/**
 * The choices Domi offered under one bubble (Domi ADR-0016 §12). When WhatsApp would render them
 * as quick-reply buttons (`interactive`), they are buttons here too and a tap is emitted. When it
 * would print them as text, they stay visibly different (dashed, with a note) but are clickable
 * as a shortcut: `typed` sends the label as typed text, WITHOUT the choice id — exactly what a
 * resident would have to write, so the turn Domi receives is the one WhatsApp would deliver.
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

  /** A quick-reply tap: the label plus the choice id, as Twilio delivers it. */
  readonly tapped = output<ChatChoiceResponse>();
  /** A shortcut for typing a choice WhatsApp would print as text: the label alone. */
  readonly typed = output<ChatChoiceResponse>();
}
