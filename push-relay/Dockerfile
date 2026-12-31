# From the repository's root: docker build -f push-relay/Dockerfile -t neutrino-push-relay .
FROM rust:1-slim-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN cargo build --release -p push-relay

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --no-create-home relay
COPY --from=build /src/target/release/push-relay /usr/local/bin/push-relay
USER relay
EXPOSE 8090
CMD ["push-relay"]
