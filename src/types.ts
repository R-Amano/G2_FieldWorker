export interface LatLon {
  lat: number;
  lon: number;
}

export interface RoadWay {
  highway: string;
  kind?: 'road' | 'railway';
  points: LatLon[];
}

export interface RoadCacheCell {
  key: string;
  lat: number;
  lon: number;
  roads: RoadWay[];
  byteSize: number;
  updatedAt: number;
}

export interface BridgeStorageLike {
  getLocalStorage?: (key: string) => Promise<string | null | undefined>;
  setLocalStorage?: (key: string, value: string) => Promise<unknown>;
}