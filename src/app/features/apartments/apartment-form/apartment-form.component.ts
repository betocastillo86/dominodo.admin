import { ChangeDetectionStrategy, Component, inject, OnInit, signal } from '@angular/core';
import { FormArray, FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { finalize, Observable, of, switchMap } from 'rxjs';
import { TablerIconComponent } from 'angular-tabler-icons';
import { PageHeaderComponent } from '../../../shared/ui/page-header/page-header.component';
import { SpinnerComponent } from '../../../shared/ui/spinner/spinner.component';
import { DataTableComponent, TableColumn } from '../../../shared/ui/data-table/data-table.component';
import { NotificationService } from '../../../core/notifications/notification.service';
import { ProblemDetails } from '../../../core/http/problem-details';
import { ApartmentsService } from '../data-access/apartments.service';
import {
  ANNEX_LABEL_MAX_LENGTH,
  ANNEX_MAX_ITEMS,
  ANNEX_MODEL_MAX_LENGTH,
  ANNEX_PLATE_MAX_LENGTH,
  APARTMENT_NUMBER_MAX,
  APARTMENT_NUMBER_MIN,
  ApartmentAnnexesDto,
  ApartmentType,
  RESIDENT_RELATION_LABELS,
  ResidentDto,
} from '../data-access/apartment.models';

/** `|` separates the API's search keys, so it is rejected in every annex value. */
const NO_SEPARATOR = Validators.pattern(/^[^|]*$/);

type VehicleGroup = FormGroup<{ plate: FormControl<string>; model: FormControl<string> }>;

/** Create or edit an apartment. Requires ?tenant=<slug> query param for tenant context. */
@Component({
  selector: 'app-apartment-form',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    RouterLink,
    PageHeaderComponent,
    SpinnerComponent,
    DataTableComponent,
    TablerIconComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './apartment-form.component.html',
})
export class ApartmentFormComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly apartmentsService = inject(ApartmentsService);
  private readonly notifications = inject(NotificationService);

  private readonly id = this.route.snapshot.paramMap.get('id');
  readonly mode: 'create' | 'edit' = this.id ? 'edit' : 'create';

  /** Tenant slug passed via ?tenant= query param. Required by all apartment API calls. */
  readonly tenantSlug = this.route.snapshot.queryParamMap.get('tenant') ?? '';
  /** Tenant id passed via ?tenantId=; used to return to the tenant edit page. */
  private readonly tenantId = this.route.snapshot.queryParamMap.get('tenantId') ?? '';

  /** Route back to the originating tenant (or the tenant list as a fallback). */
  readonly backLink: unknown[] = this.tenantId ? ['/tenants', this.tenantId, 'edit'] : ['/tenants'];

  readonly form = new FormGroup({
    // A `smallint` on the API: whole numbers only, within its range.
    number: new FormControl<number | null>(null, {
      validators: [
        Validators.required,
        Validators.min(APARTMENT_NUMBER_MIN),
        Validators.max(APARTMENT_NUMBER_MAX),
        Validators.pattern(/^\d+$/),
      ],
    }),
    type: new FormControl<ApartmentType>('Apartment', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    tower: new FormControl('', { nonNullable: true }),
    attributes: new FormControl('', { nonNullable: true }),
    // Annexes (API ADR-0029): saved through their own endpoint right after the apartment itself.
    vehicles: new FormArray<VehicleGroup>([]),
    parkingSpots: new FormArray<FormControl<string>>([]),
    storageUnits: new FormArray<FormControl<string>>([]),
  });

  readonly numberMin = APARTMENT_NUMBER_MIN;
  readonly numberMax = APARTMENT_NUMBER_MAX;
  readonly annexMaxItems = ANNEX_MAX_ITEMS;
  readonly annexPlateMaxLength = ANNEX_PLATE_MAX_LENGTH;
  readonly annexModelMaxLength = ANNEX_MODEL_MAX_LENGTH;
  readonly annexLabelMaxLength = ANNEX_LABEL_MAX_LENGTH;

  readonly loadingDetail = signal(false);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  readonly loading = this.loadingDetail;

  // Residents section (edit mode only).
  readonly residents = signal<ResidentDto[]>([]);
  readonly loadingResidents = signal(false);
  readonly residentsError = signal<string | null>(null);

  readonly residentColumns: readonly TableColumn<ResidentDto>[] = [
    { header: 'Nombre', value: (r) => r.user?.fullName ?? '—' },
    { header: 'Teléfono', value: (r) => r.user?.phone ?? '—' },
    {
      header: 'Relación',
      value: (r) => RESIDENT_RELATION_LABELS[r.relationType] ?? r.relationType,
      badgeClass: (r) => (r.relationType === 'Owner' ? 'badge bg-purple-lt' : 'badge bg-azure-lt'),
    },
    { header: 'Reside aquí', value: (r) => (r.livesHere ? 'Sí' : 'No') },
    { header: 'Inicio', value: (r) => r.startDate ?? '—' },
    { header: 'Fin', value: (r) => r.endDate ?? '—' },
    {
      header: 'Estado',
      value: (r) => (r.isActive ? 'Activo' : 'Finalizado'),
      badgeClass: (r) => (r.isActive ? 'badge bg-green-lt' : 'badge bg-secondary-lt'),
    },
  ];

  readonly residentRowKey = (r: ResidentDto): string => r.id;

  /** Id of the residency being deleted, so the table can lock just that row. */
  readonly deletingResident = signal<string | null>(null);
  /** Kept apart from `residentsError` so a failed delete does not hide the table. */
  readonly residentDeleteError = signal<string | null>(null);

  /** Bound to the table's destructive action; the table asks for confirmation first. */
  readonly removeResident = (resident: ResidentDto): void => {
    this.residentDeleteError.set(null);
    this.deletingResident.set(resident.id);
    this.apartmentsService
      .removeResident(this.id!, resident.id, this.tenantSlug)
      .pipe(finalize(() => this.deletingResident.set(null)))
      .subscribe({
        next: () => {
          this.notifications.success('Residencia eliminada');
          this.loadResidents(this.id!);
        },
        error: (err: unknown) =>
          this.residentDeleteError.set(this.toMessage(err, 'No se pudo eliminar la residencia.')),
      });
  };

  addVehicle(plate = '', model = ''): void {
    this.form.controls.vehicles.push(
      new FormGroup({
        plate: new FormControl(plate, {
          nonNullable: true,
          validators: [Validators.required, Validators.maxLength(ANNEX_PLATE_MAX_LENGTH), NO_SEPARATOR],
        }),
        model: new FormControl(model, {
          nonNullable: true,
          validators: [Validators.maxLength(ANNEX_MODEL_MAX_LENGTH), NO_SEPARATOR],
        }),
      }),
    );
  }

  addLabel(list: FormArray<FormControl<string>>, value = ''): void {
    list.push(
      new FormControl(value, {
        nonNullable: true,
        validators: [Validators.required, Validators.maxLength(ANNEX_LABEL_MAX_LENGTH), NO_SEPARATOR],
      }),
    );
  }

  ngOnInit(): void {
    if (this.mode === 'edit' && this.tenantSlug) {
      this.loadApartment(this.id!);
      this.loadResidents(this.id!);
    }
  }

  onSubmit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.saving.set(true);
    this.error.set(null);

    const raw = this.form.getRawValue();
    const number = raw.number!;
    const tower = raw.tower.trim() || null;
    const attributes = raw.attributes.trim() || null;
    const type = raw.type;
    const annexes: ApartmentAnnexesDto = {
      vehicles: raw.vehicles.map((v) => ({ plate: v.plate.trim(), model: v.model.trim() || null })),
      parkingSpots: raw.parkingSpots.map((p) => p.trim()),
      storageUnits: raw.storageUnits.map((s) => s.trim()),
    };

    if (this.mode === 'create') {
      // Two calls: if the annexes fail, the apartment already exists, so continue on its edit page.
      let createdId: string | null = null;
      this.apartmentsService
        .create({ number, type, tower, attributes }, this.tenantSlug)
        .pipe(
          switchMap(({ id }) => {
            createdId = id;
            return this.saveAnnexes(id, annexes, false);
          }),
          finalize(() => this.saving.set(false)),
        )
        .subscribe({
          next: () => this.onSuccess('Apartamento creado'),
          error: (err: unknown) => {
            if (!createdId) {
              this.handleError(err);
              return;
            }
            this.notifications.error(
              `Apartamento creado, pero no se guardaron los anexos: ${this.toMessage(err, 'error desconocido')}`,
            );
            this.router.navigate(['/apartments', createdId, 'edit'], {
              queryParams: { tenant: this.tenantSlug, tenantId: this.tenantId || null },
            });
          },
        });
    } else {
      // Annexes are a full replace, so they are always sent — an emptied list must clear.
      this.apartmentsService
        .update(this.id!, { number, type, tower, attributes }, this.tenantSlug)
        .pipe(
          switchMap(() => this.saveAnnexes(this.id!, annexes, true)),
          finalize(() => this.saving.set(false)),
        )
        .subscribe({
          next: () => this.onSuccess('Apartamento actualizado'),
          error: (err: unknown) => this.handleError(err),
        });
    }
  }

  /** Skips the call on create when there is nothing to store. */
  private saveAnnexes(id: string, annexes: ApartmentAnnexesDto, always: boolean): Observable<void> {
    const empty =
      !annexes.vehicles.length && !annexes.parkingSpots.length && !annexes.storageUnits.length;
    return !always && empty
      ? of(undefined)
      : this.apartmentsService.updateAnnexes(id, annexes, this.tenantSlug);
  }

  private loadApartment(id: string): void {
    this.loadingDetail.set(true);
    this.apartmentsService
      .getById(id, this.tenantSlug)
      .pipe(finalize(() => this.loadingDetail.set(false)))
      .subscribe({
        next: (apt) => {
          this.form.patchValue({
            number: apt.number,
            type: apt.type,
            tower: apt.tower ?? '',
            attributes: apt.attributes ?? '',
          });
          for (const v of apt.annexes?.vehicles ?? []) this.addVehicle(v.plate, v.model ?? '');
          for (const p of apt.annexes?.parkingSpots ?? []) this.addLabel(this.form.controls.parkingSpots, p);
          for (const s of apt.annexes?.storageUnits ?? []) this.addLabel(this.form.controls.storageUnits, s);
        },
        error: (err: unknown) =>
          this.error.set(this.toMessage(err, 'No se pudo cargar el apartamento.')),
      });
  }

  private loadResidents(id: string): void {
    this.loadingResidents.set(true);
    this.apartmentsService
      .getResidents(id, this.tenantSlug)
      .pipe(finalize(() => this.loadingResidents.set(false)))
      .subscribe({
        next: (residents) => this.residents.set(residents),
        error: (err: unknown) =>
          this.residentsError.set(this.toMessage(err, 'No se pudieron cargar los residentes.')),
      });
  }

  private onSuccess(message: string): void {
    this.notifications.success(message);
    this.router.navigate(this.backLink);
  }

  private handleError(err: unknown): void {
    if (err instanceof HttpErrorResponse) {
      const problem = err.error as ProblemDetails | undefined;

      if (problem?.errors?.length) {
        for (const fieldError of problem.errors) {
          const control = this.form.get(this.mapPropertyToControl(fieldError.property));
          control?.setErrors({ server: fieldError.message });
          control?.markAsTouched();
        }
        this.error.set(problem.detail ?? problem.title ?? 'Revisa los campos marcados.');
        return;
      }

      if (err.status === 409) {
        const message =
          problem?.detail ?? problem?.title ?? 'Ya existe un apartamento con ese número.';
        this.form.controls.number.setErrors({ server: message });
        this.error.set(message);
        return;
      }

      this.error.set(problem?.detail ?? problem?.title ?? 'No se pudo guardar el apartamento.');
      return;
    }
    this.error.set('No se pudo guardar el apartamento.');
  }

  /** `Vehicles[0].Plate` → `vehicles.0.plate`, the path `FormGroup.get` understands. */
  private mapPropertyToControl(property: string): string {
    return property
      .replace(/\[(\d+)\]/g, '.$1')
      .split('.')
      .map((part) => part.charAt(0).toLowerCase() + part.slice(1))
      .join('.');
  }

  private toMessage(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      const problem = err.error as ProblemDetails | undefined;
      return problem?.detail ?? problem?.title ?? fallback;
    }
    return fallback;
  }
}
