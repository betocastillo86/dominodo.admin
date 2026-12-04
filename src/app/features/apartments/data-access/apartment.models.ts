/** Parking and storage are no longer units but annexes of an apartment (API ADR-0029 §2). */
export type ApartmentType = 'Apartment' | 'House' | 'Commercial';
export type ApartmentStatus = 'Occupied' | 'Vacant';

/** Apartment as returned by `GET /apartments` (camelCase, do not rename). */
export interface ApartmentDto {
  id: string;
  tenantId: string;
  tower?: string | null;
  number: number;
  type: ApartmentType;
  status: ApartmentStatus;
}

/** Apartment detail as returned by `GET /apartments/{id}`. */
export interface ApartmentDetailDto {
  id: string;
  tenantId: string;
  tower?: string | null;
  number: number;
  type: ApartmentType;
  status: ApartmentStatus;
  attributes?: string | null;
  annexes: ApartmentAnnexesDto;
}

export interface ApartmentVehicleDto {
  plate: string;
  model?: string | null;
}

/** Vehicles, parking spots and storage units of an apartment. Repeats are allowed; nothing is unique. */
export interface ApartmentAnnexesDto {
  vehicles: ApartmentVehicleDto[];
  parkingSpots: string[];
  storageUnits: string[];
}

/** Body of `PUT /apartments/{id}/annexes` — a full replace: an empty list clears it. */
export type UpdateApartmentAnnexesRequest = ApartmentAnnexesDto;

/** Limits enforced by the API (`ApartmentAnnexes`). */
export const ANNEX_MAX_ITEMS = 10;
export const ANNEX_PLATE_MAX_LENGTH = 20;
export const ANNEX_MODEL_MAX_LENGTH = 100;
export const ANNEX_LABEL_MAX_LENGTH = 20;

/** Range the API accepts for `number` (a `smallint`): a whole number from 1 to 32767. */
export const APARTMENT_NUMBER_MIN = 1;
export const APARTMENT_NUMBER_MAX = 32767;

export interface CreateApartmentRequest {
  number: number;
  type: ApartmentType;
  tower?: string | null;
  attributes?: string | null;
}

export interface UpdateApartmentRequest {
  number: number;
  type: ApartmentType;
  tower?: string | null;
  attributes?: string | null;
}

export const APARTMENT_TYPE_LABELS: Record<ApartmentType, string> = {
  Apartment: 'Apartamento',
  House: 'Casa',
  Commercial: 'Local comercial',
};

export const APARTMENT_STATUS_LABELS: Record<ApartmentStatus, string> = {
  Occupied: 'Ocupado',
  Vacant: 'Disponible',
};

export const APARTMENT_STATUS_BADGES: Record<ApartmentStatus, string> = {
  Occupied: 'badge bg-blue-lt',
  Vacant: 'badge bg-green-lt',
};

export type ResidentRelationType = 'Owner' | 'Renter';

export interface ResidentUserDto {
  fullName: string;
  phone: string;
}

/** Resident as returned by `GET /apartments/{apartmentId}/residents` (camelCase, do not rename). */
export interface ResidentDto {
  id: string;
  apartmentId: string;
  userId: string;
  user?: ResidentUserDto | null;
  relationType: string;
  livesHere: boolean;
  startDate?: string | null;
  endDate?: string | null;
  isActive: boolean;
}

export const RESIDENT_RELATION_LABELS: Record<string, string> = {
  Owner: 'Propietario',
  Renter: 'Arrendatario',
};
