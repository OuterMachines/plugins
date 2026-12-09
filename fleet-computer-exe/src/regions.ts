export const EXE_REGIONS = [
  { value: "lax", label: "Los Angeles, USA (lax)" },
  { value: "dal", label: "Dallas, USA (dal)" },
  { value: "nyc", label: "New York, USA (nyc)" },
  { value: "lon", label: "London, UK (lon)" },
  { value: "fra", label: "Frankfurt, Germany (fra)" },
  { value: "sgp", label: "Singapore (sgp)" },
  { value: "tyo", label: "Tokyo, Japan (tyo)" },
  { value: "syd", label: "Sydney, Australia (syd)" },
] as const

export const exeRegionLabel = (region: string) =>
  EXE_REGIONS.find((candidate) => candidate.value === region)?.label ?? region

export const isExeRegion = (region: string) =>
  EXE_REGIONS.some((candidate) => candidate.value === region)
