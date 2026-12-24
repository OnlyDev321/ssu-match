package com.campusmatch.academic;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

import java.time.Duration;
import java.time.Instant;
import java.util.Objects;

@Service
@RequiredArgsConstructor
@Slf4j
public class AcademicCatalogService {
    private static final int SCHEMA_VERSION = 1;
    private static final Duration SYNC_MAX_AGE = Duration.ofDays(7);

    private final AcademicCatalogRepository repository;
    private final SsuAcademicSource source;
    private final ObjectMapper mapper;
    private volatile AcademicCatalog cachedCatalog;

    public AcademicCatalog get() {
        var cached = cachedCatalog;
        if (cached != null) return cached;

        var loaded = loadFromRepository();
        if (loaded == null) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "CATALOG_UNAVAILABLE");
        }
        cachedCatalog = loaded;
        return loaded;
    }

    // Bootstrap once on startup (and retry hourly only if initialization failed while DB was unavailable).
    // Once cached in memory, subsequent hourly ticks perform zero database queries so Neon can scale to zero.
    @Scheduled(initialDelay = 1000, fixedDelay = 3600000)
    public void initialize() {
        if (cachedCatalog != null) return;

        AcademicCatalog catalog;
        try {
            catalog = loadFromRepository();
        } catch (Exception error) {
            log.warn("Could not read SSU catalog snapshot from database", error);
            return;
        }

        if (catalog == null || !Integer.valueOf(SCHEMA_VERSION).equals(catalog.schemaVersion())) {
            // Verified public SSU snapshot: first deployment also works during a source outage.
            try (var input = new org.springframework.core.io.ClassPathResource("academic/ssu-catalog.json").getInputStream()) {
                var seed = mapper.readValue(input, AcademicCatalog.class);
                var row = new AcademicCatalogSnapshot();
                row.setPayload(mapper.writeValueAsString(seed));
                repository.saveAndFlush(row);
                catalog = seed;
            } catch (Exception error) {
                log.warn("Could not initialize SSU catalog snapshot", error);
                return;
            }
        }

        cachedCatalog = catalog;
        if (catalog.syncedAt() == null || catalog.syncedAt().isBefore(Instant.now().minus(SYNC_MAX_AGE))) {
            synchronize();
        }
    }

    @Scheduled(cron = "${campusmatch.academic-sync.cron:0 0 4 * * SUN}", zone = "Asia/Seoul")
    public synchronized void synchronize() {
        try {
            var catalog = source.fetch();
            var current = cachedCatalog;
            if (current != null
                    && Objects.equals(current.schemaVersion(), catalog.schemaVersion())
                    && Objects.equals(current.source(), catalog.source())
                    && Objects.equals(current.colleges(), catalog.colleges())) {
                log.info("SSU academic catalog unchanged ({} units); skipping database write", catalog.colleges().size());
                return;
            }
            var row = new AcademicCatalogSnapshot();
            row.setPayload(mapper.writeValueAsString(catalog));
            repository.saveAndFlush(row);
            cachedCatalog = catalog;
            log.info("SSU academic catalog synchronized: {} units", catalog.colleges().size());
        } catch (Exception error) {
            log.warn("SSU academic sync failed; keeping last successful snapshot", error);
        }
    }

    private AcademicCatalog loadFromRepository() {
        return repository.findById(1L)
                .map(row -> mapper.readValue(row.getPayload(), AcademicCatalog.class))
                .orElse(null);
    }
}
