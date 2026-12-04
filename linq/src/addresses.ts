import { Schema } from "effect"

const LINQ_API_URL = "https://api.linqapp.com/api/partner"
const LINQ_BACKEND_URL = "https://prod.zero-service.linqapp.com"
const LINQ_RELAY_SOCKET_URL =
  "wss://9r8ugjg4s0.execute-api.us-east-1.amazonaws.com/prod"
const LINQ_RELAY_URL = "https://webhook.linqapp.com"

export const LINQ_ACCOUNT_INFO_URL = `${LINQ_BACKEND_URL}/cli/account-info`
export const LINQ_CONTACTS_ADD_URL = `${LINQ_BACKEND_URL}/cli/contacts/add`
export const LINQ_CONTACTS_REMOVE_URL = `${LINQ_BACKEND_URL}/cli/contacts/remove`

export const LinqAddressesSchema = Schema.Struct({
  api: Schema.String,
  backend: Schema.String,
  relaySocket: Schema.String,
  relay: Schema.String,
})
export type LinqAddresses = Schema.Schema.Type<typeof LinqAddressesSchema>

export const LinqAddressSettingsSchema = Schema.Struct({
  apiUrl: Schema.optional(Schema.String),
  backendUrl: Schema.optional(Schema.String),
  relaySocketUrl: Schema.optional(Schema.String),
  relayUrl: Schema.optional(Schema.String),
})
type LinqAddressSettings = Schema.Schema.Type<typeof LinqAddressSettingsSchema>

function address(given: string | undefined, fallback: string): string {
  const trimmed = given?.trim() ?? ""
  return (trimmed.length > 0 ? trimmed : fallback).replace(/\/+$/u, "")
}

export function linqAddresses(settings: LinqAddressSettings): LinqAddresses {
  return {
    api: address(settings.apiUrl, LINQ_API_URL),
    backend: address(settings.backendUrl, LINQ_BACKEND_URL),
    relaySocket: address(settings.relaySocketUrl, LINQ_RELAY_SOCKET_URL),
    relay: address(settings.relayUrl, LINQ_RELAY_URL),
  }
}
