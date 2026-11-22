export interface ArtefactoMeta {
  name: string;
  type: string;
  summary: string;
  updatedAt: string;
  version: string;
}

export interface Sesion {
  id: string;
  titulo: string;
  estado: 'Saludable' | 'En riesgo' | 'Archivado';
  tamañoPB: number;
  tamañoPBFormateado: string;
  fechaModificacion: string | null;
  totalArtefactos: number;
  artefactos: ArtefactoMeta[];
  archivosResolved: number;
  fuente: 'brain' | 'implicit';
}

export interface SaludSistema {
  tamañoTotal: string;
  tamañoTotalBytes: number;
  totalConversaciones: number;
  totalArtefactos: number;
  totalImagenes: number;
  totalSesionesBrain: number;
  totalResolved: number;
  seguridadSesiones: number;
  externalizacionPrompts: number;
  riesgoContexto: number;
  conversacionesGrandes: number;
  basePath: string;
}

export interface ArchivoSalida {
  titulo: string;
  sesionId: string;
  ruta: string;
  tipo: string;
  tamaño: string;
  tamañoBytes: number;
  fechaModificacion: string;
  sincronizado: boolean;
}

export interface ResultadoApertura {
  exito: boolean;
  mensaje: string;
}

export interface KnowledgeArtifact {
  nombre: string;
  contenido: string | null;
  tamaño: string;
}

export interface KnowledgeItem {
  id: string;
  titulo: string;
  resumen: string;
  referencias: string[];
  tags: string[];
  proyecto: string;
  creadoEn: string | null;
  actualizadoEn: string | null;
  artefactos: KnowledgeArtifact[];
}

export interface ApiProjectUsage {
  proyecto: string;
  consumoMensual: number;
}

export interface ApiConfig {
  id: string;
  nombre: string;
  tipo: string;
  apiKey: string;
  saldo: number;
  limiteAlerta: number;
  color: string;
  proyectos: ApiProjectUsage[];
  notas: string[];
  url: string;
  status?: 'OK' | 'ERROR' | 'SYNCING' | 'UNKNOWN';
}

export interface ServerProject {
  nombre: string;
  desc: string;
  color: string;
  activo: boolean;
}

export interface ServerContainer {
  nombre: string;
  puerto: string;
  activo: boolean;
}

export interface ServerConfig {
  id: string;
  nombre: string;
  ip: string;
  proveedor: string;
  os: string;
  ram: string;
  color: string;
  ssh: string;
  proyectos: ServerProject[];
  containers: ServerContainer[];
  notas: string[];
}

export interface MaintenanceExtInfo {
  nombre: string;
  tamaño: string;
}

export interface MaintenanceInfo {
  extensiones: {
    total: number;
    innecesarias: number;
    listaInnecesarias: MaintenanceExtInfo[];
    tamañoTotal: string;
    tamañoInnecesarias: string;
  };
  browserProfile: {
    tamaño: string;
    tamañoBytes: number;
    cacheLimpiable: string;
    cacheLimpiableBytes: number;
  };
  appSupport: {
    tamaño: string;
    tamañoBytes: number;
  };
}

export interface AntigravityAPI {
  getSessions: () => Promise<Sesion[]>;
  getSystemHealth: () => Promise<SaludSistema>;
  getAllOutputs: () => Promise<ArchivoSalida[]>;
  getKnowledge: () => Promise<KnowledgeItem[]>;
  openVault: () => Promise<void>;
  openConversation: (sessionId: string) => Promise<ResultadoApertura>;
  createKI: (data: { titulo: string; resumen: string; contenido: string }) => Promise<ResultadoApertura>;
  deleteKI: (kiId: string) => Promise<ResultadoApertura>;
  getKiAutoMode: () => Promise<boolean>;
  setKiAutoMode: (auto: boolean) => Promise<boolean>;
  getServers: () => Promise<ServerConfig[]>;
  saveServer: (server: ServerConfig) => Promise<{ exito: boolean; mensaje: string }>;
  deleteServer: (serverId: string) => Promise<{ exito: boolean; mensaje: string }>;
  checkServer: (server: ServerConfig) => Promise<{ exito: boolean; servidor: ServerConfig; mensaje: string }>;
  getApis: () => Promise<ApiConfig[]>;
  saveApi: (api: ApiConfig) => Promise<{ exito: boolean; mensaje: string }>;
  deleteApi: (apiId: string) => Promise<{ exito: boolean; mensaje: string }>;
  syncApis: () => Promise<ApiConfig[]>;
  // Mantenimiento profundo
  getMaintenanceInfo: () => Promise<MaintenanceInfo>;
  listExtensions: () => Promise<{ total: number; esenciales: number; innecesarias: number; extensiones: { id: string; version: string; esencial: boolean; tamaño: string; tamañoBytes: number }[] }>;
  // Auto-check servidores
  getServerStatuses: () => Promise<Record<string, { ok: boolean; lastCheck: string; ram: string; nombre: string }>>;
  forceCheckServers: () => Promise<Record<string, { ok: boolean; lastCheck: string; ram: string; nombre: string }>>;
  onServerStatuses: (callback: (statuses: Record<string, { ok: boolean; lastCheck: string; ram: string; nombre: string }>) => void) => () => void;
}

declare global {
  interface Window {
    antigravity: AntigravityAPI;
  }
}
