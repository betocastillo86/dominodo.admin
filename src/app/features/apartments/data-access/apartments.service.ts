import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { PagedResult } from '../../../core/models/paged-result';
import {
  ApartmentDetailDto,
  ApartmentDto,
  CreateApartmentRequest,
  ResidentDto,
  UpdateApartmentAnnexesRequest,
  UpdateApartmentRequest,
} from './apartment.models';

/** Data-access for the Apartments feature. All API calls require X-Tenant header with the tenant slug. */
@Injectable({ providedIn: 'root' })
export class ApartmentsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiBaseUrl}/apartments`;

  /** Paged apartments for a tenant — used by the tenant form's embedded section. */
  query(
    tenantSlug: string,
    page: number,
    pageSize: number,
    residentUserId?: string,
    search?: string,
  ): Observable<PagedResult<ApartmentDto>> {
    let params = new HttpParams().set('page', page).set('pageSize', pageSize);
    if (residentUserId) params = params.set('residentUserId', residentUserId);
    if (search) params = params.set('search', search);
    return this.http.get<PagedResult<ApartmentDto>>(this.base, {
      params,
      headers: { 'X-Tenant': tenantSlug },
    });
  }

  /** Lists the residents of an apartment (array, not paged). */
  getResidents(apartmentId: string, tenantSlug: string): Observable<ResidentDto[]> {
    return this.http.get<ResidentDto[]>(`${this.base}/${apartmentId}/residents`, {
      headers: { 'X-Tenant': tenantSlug },
    });
  }

  /** Deletes a residency row outright (history included) — `DELETE /apartments/{id}/residents/{residentId}`. */
  removeResident(apartmentId: string, residentId: string, tenantSlug: string): Observable<void> {
    return this.http.delete<void>(`${this.base}/${apartmentId}/residents/${residentId}`, {
      headers: { 'X-Tenant': tenantSlug },
    });
  }

  /** Returns all apartments for a tenant (up to 500) as a plain array — for catalog/lookup selects. */
  listForTenant(tenantSlug: string): Observable<ApartmentDto[]> {
    return this.query(tenantSlug, 1, 500).pipe(map((r) => r.items));
  }

  getById(id: string, tenantSlug: string): Observable<ApartmentDetailDto> {
    return this.http.get<ApartmentDetailDto>(`${this.base}/${id}`, {
      headers: { 'X-Tenant': tenantSlug },
    });
  }

  /** Returns the new apartment's id. */
  create(body: CreateApartmentRequest, tenantSlug: string): Observable<{ id: string }> {
    return this.http.post<{ id: string }>(this.base, body, { headers: { 'X-Tenant': tenantSlug } });
  }

  update(id: string, body: UpdateApartmentRequest, tenantSlug: string): Observable<void> {
    return this.http.put<void>(`${this.base}/${id}`, body, { headers: { 'X-Tenant': tenantSlug } });
  }

  /** Replaces vehicles, parking spots and storage units — `PUT /apartments/{id}/annexes`. */
  updateAnnexes(id: string, body: UpdateApartmentAnnexesRequest, tenantSlug: string): Observable<void> {
    return this.http.put<void>(`${this.base}/${id}/annexes`, body, {
      headers: { 'X-Tenant': tenantSlug },
    });
  }
}
