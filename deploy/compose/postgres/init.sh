#!/bin/sh
# First-start initialisation of the compose stack's Postgres (runs once, from
# /docker-entrypoint-initdb.d, as the postgres superuser):
#   - sentinal_owner: owns the database, runs `knowledge-server migrate`;
#   - sentinal_app:   the server's role — LOGIN, NOSUPERUSER, NOBYPASSRLS
#                     (row-level security must apply to it);
#   - database `sentinal` with the pgvector extension.
# Passwords come from the container environment (.env), never from this file.
set -eu

psql -v ON_ERROR_STOP=1 --username postgres \
  -v owner_pw="$KNOWLEDGE_OWNER_DB_PASSWORD" \
  -v app_pw="$KNOWLEDGE_APP_DB_PASSWORD" <<'SQL'
CREATE ROLE sentinal_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE sentinal_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD :'app_pw';
CREATE DATABASE sentinal OWNER sentinal_owner;
\connect sentinal
CREATE EXTENSION IF NOT EXISTS vector;
SQL
