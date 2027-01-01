// Consolidated Diesel schema for all modules.

// ── Auth ─────────────────────────────────────────────────────────────────────

diesel::table! {
    users (id) {
        id -> Text,
        email -> Text,
        name -> Text,
        password_hash -> Text,
        created_at -> Timestamp,
        role -> Text,
        totp_secret -> Nullable<Text>,
        totp_enabled -> Integer,
        deleted_at -> Nullable<Timestamp>,
        // Added in migration 005
        public_key -> Nullable<Text>,
        // Added in migration 120
        disabled_at -> Nullable<Timestamp>,
        password_changed_at -> Nullable<Timestamp>,
        password_expired_at -> Nullable<Timestamp>,
        // Added in migration 123
        failed_login_attempts -> Integer,
        locked_out_at -> Nullable<Timestamp>,
        // Added in migration 152
        email_verified_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    password_policies (id) {
        id -> Text,
        min_length -> Integer,
        require_uppercase -> Bool,
        require_lowercase -> Bool,
        require_number -> Bool,
        require_symbol -> Bool,
        max_age_days -> Integer,
        updated_at -> Timestamp,
        // Added in migration 123
        forbidden_characters -> Text,
        lockout_threshold -> Integer,
        history_count -> Integer,
    }
}

diesel::table! {
    password_history (id) {
        id -> Text,
        user_id -> Text,
        password_hash -> Text,
        created_at -> Timestamp,
    }
}

diesel::table! {
    refresh_tokens (id) {
        id -> Text,
        user_id -> Text,
        token_hash -> Text,
        expires_at -> Timestamp,
        created_at -> Timestamp,
        device_name -> Nullable<Text>,
        user_agent -> Nullable<Text>,
        ip_address -> Nullable<Text>,
        last_used_at -> Nullable<Timestamp>,
        rotated_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    totp_backup_codes (id) {
        id -> Text,
        user_id -> Text,
        code_hash -> Text,
        used_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
    }
}

diesel::table! {
    user_profiles (user_id) {
        user_id -> Text,
        theme -> Nullable<Text>,
        bio -> Nullable<Text>,
        avatar -> Nullable<Text>,
        profile_image -> Nullable<Text>,
        website -> Nullable<Text>,
        social_links -> Nullable<Text>,
        language -> Nullable<Text>,
        timezone -> Nullable<Text>,
        country -> Nullable<Text>,
        email_marketing -> Integer,
        email_general -> Integer,
        email_updates -> Integer,
        email_critical -> Integer,
        updated_at -> Timestamp,
    }
}

// ── Calendar ─────────────────────────────────────────────────────────────────

diesel::table! {
    events (id) {
        id -> Text,
        user_id -> Text,
        title -> Text,
        description -> Nullable<Text>,
        start_time -> Timestamp,
        end_time -> Timestamp,
        all_day -> Bool,
        location -> Nullable<Text>,
        recurrence_rule -> Nullable<Text>,
        external_id -> Nullable<Text>,
        source -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        timezone -> Nullable<Text>,
        deleted_at -> Nullable<Timestamp>,
        recurring_event_id -> Nullable<Text>,
        original_start_time -> Nullable<Timestamp>,
        cancelled -> Bool,
        calendar_id -> Nullable<Text>,
        availability -> Text,
    }
}

diesel::table! {
    calendars (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        color -> Text,
        visible -> Bool,
        read_only -> Bool,
        kind -> Text,
        is_default -> Bool,
        source -> Nullable<Text>,
        country -> Nullable<Text>,
        region -> Nullable<Text>,
        include_observances -> Bool,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    reminders (id) {
        id -> Text,
        user_id -> Text,
        title -> Text,
        due_time -> Timestamp,
        completed -> Bool,
        recurrence_rule -> Nullable<Text>,
        linked_event_id -> Nullable<Text>,
        notified_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        linked_task_id -> Nullable<Text>,
        lead_seconds -> Nullable<BigInt>,
    }
}

diesel::table! {
    event_attachments (id) {
        id -> Text,
        event_id -> Text,
        file_id -> Nullable<Text>,
        name -> Nullable<Text>,
        note -> Nullable<Text>,
    }
}

diesel::table! {
    event_attendees (id) {
        id -> Text,
        event_id -> Text,
        email -> Text,
    }
}

diesel::table! {
    event_invitations (id) {
        id -> Text,
        event_id -> Text,
        organizer_id -> Text,
        email -> Text,
        user_id -> Nullable<Text>,
        reply -> Text,
        told_reply -> Text,
        guest_event_id -> Nullable<Text>,
        sent_hash -> Nullable<Text>,
        sequence -> Integer,
        checked_at -> Nullable<Timestamp>,
        attempts -> Integer,
        next_try_at -> Nullable<Timestamp>,
        withdrawn_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
    }
}

diesel::table! {
    invitation_messages (id) {
        id -> Text,
        organizer_id -> Text,
        email -> Text,
        sent_at -> Timestamp,
    }
}

diesel::table! {
    invitation_blocks (email) {
        email -> Text,
        created_at -> Timestamp,
    }
}

diesel::table! {
    calendar_connections (id) {
        id -> Text,
        user_id -> Text,
        provider -> Text,
        access_token -> Text,
        refresh_token -> Nullable<Text>,
        expires_at -> Nullable<Timestamp>,
        sync_cursor -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        email -> Nullable<Text>,
        caldav_url -> Nullable<Text>,
        two_way -> Bool,
        can_write -> Bool,
        pushed_at -> Nullable<Timestamp>,
        write_error -> Nullable<Text>,
    }
}

diesel::table! {
    calendar_links (event_id) {
        event_id -> Text,
        user_id -> Text,
        provider -> Text,
        external_id -> Nullable<Text>,
        series_external_id -> Nullable<Text>,
        create_key -> Text,
        read_only -> Bool,
        local_base -> Nullable<Text>,
        remote_base -> Nullable<Text>,
        href -> Nullable<Text>,
    }
}

diesel::table! {
    task_lists (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        color -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    tasks (id) {
        id -> Text,
        user_id -> Text,
        title -> Text,
        notes -> Nullable<Text>,
        done -> Bool,
        due_date -> Nullable<Timestamp>,
        position -> Integer,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        event_id -> Nullable<Text>,
        due_has_time -> Bool,
        start_date -> Nullable<Timestamp>,
        start_has_time -> Bool,
        priority -> Nullable<Integer>,
        estimate_minutes -> Nullable<Integer>,
        location -> Nullable<Text>,
        recurrence_rule -> Nullable<Text>,
        repeat_after_completion -> Bool,
        geo_place_id -> Nullable<Text>,
        geo_lat -> Nullable<Double>,
        geo_lng -> Nullable<Double>,
        geo_radius_m -> Nullable<Integer>,
    }
}

diesel::table! {
    task_places (id) {
        id -> Text,
        user_id -> Text,
        encrypted_payload -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    task_tags (task_id, tag) {
        task_id -> Text,
        tag -> Text,
    }
}

diesel::table! {
    task_attachments (id) {
        id -> Text,
        task_id -> Text,
        file_id -> Nullable<Text>,
        name -> Nullable<Text>,
        note -> Nullable<Text>,
    }
}

diesel::table! {
    task_list_memberships (task_id, list_id) {
        task_id -> Text,
        list_id -> Text,
    }
}

// ── Docs ─────────────────────────────────────────────────────────────────────

// ── Relay (encrypted live editing) ───────────────────────────────────────────

diesel::table! {
    relay_updates (file_id, seq) {
        file_id -> Text,
        seq -> BigInt,
        sender_id -> Text,
        ciphertext -> Binary,
        created_at -> Timestamp,
    }
}

diesel::table! {
    relay_heads (file_id) {
        file_id -> Text,
        last_seq -> BigInt,
        compacted_through -> BigInt,
        epoch -> BigInt,
    }
}

diesel::table! {
    doc_yjs_state (file_id) {
        file_id -> Text,
        state -> Binary,
        updated_at -> Timestamp,
        content_version -> Nullable<Integer>,
    }
}

// ── Notes ────────────────────────────────────────────────────────────────────

diesel::table! {
    notes (file_id) {
        file_id -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    file_links (source_file_id, target_file_id) {
        source_file_id -> Text,
        target_file_id -> Text,
        created_at -> Timestamp,
    }
}

diesel::table! {
    file_aliases (file_id, alias_lower) {
        file_id -> Text,
        alias -> Text,
        alias_lower -> Text,
        created_at -> Timestamp,
    }
}

// ── Photos ───────────────────────────────────────────────────────────────────

diesel::table! {
    photos (id) {
        id -> Text,
        user_id -> Text,
        file_id -> Text,
        is_starred -> Bool,
        is_archived -> Bool,
        deleted_at -> Nullable<Timestamp>,
        capture_date -> Nullable<Timestamp>,
        metadata -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        is_locked -> Integer,
        strip_gps -> Integer,
    }
}

diesel::table! {
    photo_edits (photo_id) {
        photo_id -> Text,
        edits_json -> Text,
        preview_storage_path -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    locked_folder_settings (user_id) {
        user_id -> Text,
        is_enabled -> Integer,
        pin_hash -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    albums (id) {
        id -> Text,
        user_id -> Text,
        title -> Text,
        description -> Nullable<Text>,
        is_auto -> Bool,
        person_id -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    album_photos (album_id, photo_id) {
        album_id -> Text,
        photo_id -> Text,
        added_at -> Timestamp,
    }
}

diesel::table! {
    faces (id) {
        id -> Text,
        photo_id -> Text,
        bounding_box -> Text,
        thumbnail -> Nullable<Text>,
        thumbnail_mime_type -> Nullable<Text>,
        person_id -> Nullable<Text>,
        embedding -> Nullable<Text>,
        created_at -> Timestamp,
    }
}

diesel::table! {
    face_suggestions (id) {
        id -> Text,
        face_id -> Text,
        person_id -> Text,
        confidence -> Float,
        status -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    training_signals (id) {
        id -> Text,
        user_id -> Text,
        face_id -> Text,
        person_id -> Text,
        action -> Text,
        processed -> Bool,
        created_at -> Timestamp,
    }
}

diesel::table! {
    user_recognition_thresholds (user_id) {
        user_id -> Text,
        auto_tag_threshold -> Float,
        suggest_threshold -> Float,
        total_accepts -> Integer,
        total_rejects -> Integer,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    persons (id) {
        id -> Text,
        user_id -> Text,
        cover_face_id -> Nullable<Text>,
        cover_thumbnail -> Nullable<Text>,
        cover_thumbnail_mime_type -> Nullable<Text>,
        face_count -> Integer,
        name -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

// ── Sheets ───────────────────────────────────────────────────────────────────
//
// There is no `sheets` table: a file is a spreadsheet because its mime type
// says so (see `drive::storage::native_types`). `named_ranges` is the only
// spreadsheet-specific state, and it hangs off `files` directly.

diesel::table! {
    named_ranges (id) {
        id -> Text,
        sheet_db_id -> Text,
        sheet_id -> Text,
        start_row -> Integer,
        start_col -> Integer,
        end_row -> Integer,
        end_col -> Integer,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

// ── Drawing ──────────────────────────────────────────────────────────────────

// ── Slides ───────────────────────────────────────────────────────────────────

diesel::table! {
    slide_themes (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        primary_color -> Text,
        background_color -> Text,
        text_color -> Text,
        accent_color -> Text,
        font_family -> Text,
        background_image -> Nullable<Text>,
        gradient_background -> Nullable<Text>,
        default_transition -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        is_system -> Bool,
    }
}

// ── Diagrams ─────────────────────────────────────────────────────────────────

diesel::table! {
    diagram_yjs_state (file_id) {
        file_id -> Text,
        state -> Binary,
        updated_at -> Timestamp,
        content_version -> Nullable<Integer>,
    }
}

diesel::table! {
    diagram_comments (id) {
        id -> Text,
        file_id -> Text,
        user_id -> Text,
        content -> Text,
        parent_id -> Nullable<Text>,
        shape_id -> Nullable<Text>,
        resolved -> Bool,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    diagram_third_party_libraries (id) {
        id -> Text,
        name -> Text,
        url -> Text,
        private_path -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

// ── Drive ────────────────────────────────────────────────────────────────────

diesel::table! {
    folders (id) {
        id -> Text,
        user_id -> Text,
        parent_id -> Nullable<Text>,
        name -> Text,
        is_starred -> Bool,
        color -> Nullable<Text>,
        deleted_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        // Added in migration 021
        starred_at -> Nullable<Timestamp>,
        // Added in migration 027
        shared_drive_id -> Nullable<Text>,
        // Added in migration 128
        team_id -> Nullable<Text>,
    }
}

diesel::table! {
    files (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        size_bytes -> BigInt,
        mime_type -> Text,
        storage_path -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        // Added in migration 005
        folder_id -> Nullable<Text>,
        is_starred -> Bool,
        deleted_at -> Nullable<Timestamp>,
        // Added in migration 020; the blob half moved to the file store and
        // was dropped in migration 132, leaving the MIME type to say that a
        // `<user>/<file>/.thumb` exists and what it is.
        cover_thumbnail_mime_type -> Nullable<Text>,
        // Added in migration 021
        starred_at -> Nullable<Timestamp>,
        // Added in migration 027
        shared_drive_id -> Nullable<Text>,
        // Added in migration 037
        encrypted_metadata -> Nullable<Text>,
        // Added in migration 100
        content_version -> Integer,
        // Added in migration 111
        imported_at -> Nullable<Timestamp>,
        import_source -> Nullable<Text>,
        // Added in migration 128
        team_id -> Nullable<Text>,
    }
}

diesel::table! {
    user_quotas (user_id) {
        user_id -> Text,
        used_bytes -> BigInt,
        daily_upload_bytes -> BigInt,
        daily_reset_at -> Timestamp,
        quota_bytes -> Nullable<BigInt>,
        daily_cap_bytes -> Nullable<BigInt>,
    }
}

diesel::table! {
    quota_requests (id) {
        id -> Text,
        user_id -> Text,
        requested_bytes -> BigInt,
        reason -> Nullable<Text>,
        status -> Text,
        granted_bytes -> Nullable<BigInt>,
        decision_note -> Nullable<Text>,
        decided_by -> Nullable<Text>,
        decided_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
    }
}

diesel::table! {
    shortcuts (id) {
        id -> Text,
        user_id -> Text,
        target_file_id -> Text,
        folder_id -> Nullable<Text>,
        created_at -> Timestamp,
    }
}

diesel::table! {
    file_versions (id) {
        id -> Text,
        file_id -> Text,
        user_id -> Text,
        version_number -> Integer,
        size_bytes -> BigInt,
        storage_path -> Text,
        label -> Nullable<Text>,
        created_at -> Timestamp,
        // Added in migration 034
        is_named -> Bool,
    }
}

// Added in migration 118. One row, keyed 'default'.
diesel::table! {
    version_retention_settings (id) {
        id -> Text,
        enabled -> Bool,
        retention_days -> Integer,
        min_versions -> Integer,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    share_links (id) {
        id -> Text,
        resource_type -> Text,
        resource_id -> Text,
        token -> Text,
        visibility -> Text,
        role -> Text,
        expires_at -> Nullable<Timestamp>,
        is_active -> Bool,
        created_by -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        // Added in migration 155 (#321).
        password_hash -> Nullable<Text>,
        session_epoch -> Integer,
        public_key -> Nullable<Text>,
        sealed_seed -> Nullable<Text>,
        sealed_seed_key_version -> Nullable<Integer>,
    }
}

diesel::table! {
    permissions (id) {
        id -> Text,
        resource_type -> Text,
        resource_id -> Text,
        user_id -> Text,
        role -> Text,
        granted_by -> Text,
        created_at -> Timestamp,
        // Added in migration 010
        user_email -> Text,
        user_name -> Text,
    }
}

diesel::table! {
    access_requests (id) {
        id -> Text,
        resource_type -> Text,
        resource_id -> Text,
        requester_id -> Text,
        requester_email -> Text,
        requester_name -> Text,
        message -> Nullable<Text>,
        requested_role -> Text,
        status -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    workspace_settings (id) {
        id -> Text,
        allowed_domain -> Nullable<Text>,
        restrict_shares_to_domain -> Bool,
        block_external_link_sharing -> Bool,
        domain_only_links -> Bool,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        // Added in migration 033
        require_2fa -> Integer,
        default_restrict_download_viewer -> Integer,
        default_restrict_print_copy_viewer -> Integer,
    }
}

diesel::table! {
    worker_jobs (id) {
        id -> Text,
        job_type -> Text,
        payload -> Text,
        status -> Text,
        error_message -> Nullable<Text>,
        worker_id -> Nullable<Text>,
        timeout_secs -> Integer,
        started_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    worker_registrations (id) {
        id -> Text,
        callback_url -> Text,
        registered_at -> Timestamp,
        last_seen_at -> Timestamp,
    }
}

diesel::table! {
    doc_suggestions (id) {
        id -> Text,
        file_id -> Text,
        user_id -> Text,
        user_name -> Text,
        content_json -> Text,
        status -> Text,
        created_at -> Timestamp,
        resolved_at -> Nullable<Timestamp>,
        resolved_by -> Nullable<Text>,
    }
}

diesel::table! {
    comments (id) {
        id -> Text,
        file_id -> Text,
        user_id -> Text,
        user_name -> Text,
        anchor_json -> Nullable<Text>,
        body -> Text,
        status -> Text,
        assignee_id -> Nullable<Text>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        resolved_at -> Nullable<Timestamp>,
        resolved_by -> Nullable<Text>,
    }
}

diesel::table! {
    comment_replies (id) {
        id -> Text,
        comment_id -> Text,
        user_id -> Text,
        user_name -> Text,
        body -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    notifications (id) {
        id -> Text,
        recipient_id -> Text,
        event_type -> Text,
        payload -> Text,
        is_read -> Integer,
        email_sent -> Integer,
        created_at -> Timestamp,
    }
}

diesel::table! {
    file_activity_log (id) {
        id -> Text,
        file_id -> Text,
        user_id -> Text,
        user_name -> Text,
        action -> Text,
        detail_json -> Nullable<Text>,
        created_at -> Timestamp,
        // Added in migration 029
        resource_type -> Text,
        ip_address -> Nullable<Text>,
        user_agent -> Nullable<Text>,
    }
}

diesel::table! {
    file_access_scores (file_id) {
        file_id -> Text,
        user_id -> Text,
        score -> Double,
        computed_at -> Timestamp,
    }
}

diesel::table! {
    file_summaries (file_id) {
        file_id -> Text,
        summary -> Text,
        generated_at -> Timestamp,
    }
}

diesel::table! {
    file_classifications (file_id) {
        file_id -> Text,
        labels -> Text,
        classified_at -> Timestamp,
    }
}

// ── Team Spaces ──────────────────────────────────────────────────────────────

diesel::table! {
    teams (id) {
        id -> Text,
        name -> Text,
        slug -> Text,
        description -> Nullable<Text>,
        avatar_color -> Nullable<Text>,
        avatar_emoji -> Nullable<Text>,
        visibility -> Text,
        created_by -> Text,
        default_page_id -> Nullable<Text>,
        storage_used_bytes -> BigInt,
        storage_limit_bytes -> Nullable<BigInt>,
        settings_json -> Nullable<Text>,
        archived_at -> Nullable<Timestamp>,
        deleted_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    team_members (id) {
        id -> Text,
        team_id -> Text,
        user_id -> Text,
        user_email -> Text,
        user_name -> Text,
        role -> Text,
        added_by -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    team_join_requests (id) {
        id -> Text,
        team_id -> Text,
        user_id -> Text,
        user_email -> Text,
        user_name -> Text,
        message -> Nullable<Text>,
        status -> Text,
        decided_by -> Nullable<Text>,
        decided_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    team_pages (id) {
        id -> Text,
        team_id -> Text,
        parent_page_id -> Nullable<Text>,
        title -> Text,
        slug -> Text,
        content_md -> Text,
        icon -> Nullable<Text>,
        cover_image -> Nullable<Text>,
        sort_order -> Integer,
        is_home -> Integer,
        published -> Integer,
        created_by -> Text,
        last_edited_by -> Text,
        deleted_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    team_page_versions (id) {
        id -> Text,
        page_id -> Text,
        version_number -> Integer,
        title -> Text,
        content_md -> Text,
        label -> Nullable<Text>,
        created_by -> Text,
        created_by_name -> Text,
        created_at -> Timestamp,
    }
}

// ── Added in migration 148 ────────────────────────────────────────────────────
diesel::table! {
    invites (id) {
        id -> Text,
        inviter_id -> Text,
        kind -> Text,
        token_hash -> Text,
        invitee_email -> Nullable<Text>,
        note -> Nullable<Text>,
        created_at -> Timestamp,
        expires_at -> Timestamp,
        accepted_at -> Nullable<Timestamp>,
        accepted_user_id -> Nullable<Text>,
        revoked_at -> Nullable<Timestamp>,
        use_count -> Integer,
    }
}

// ── Added in migration 151 ────────────────────────────────────────────────────
diesel::table! {
    password_resets (id) {
        id -> Text,
        user_id -> Text,
        token_hash -> Text,
        created_at -> Timestamp,
        expires_at -> Timestamp,
        used_at -> Nullable<Timestamp>,
        revoked_at -> Nullable<Timestamp>,
    }
}

// ── Added in migration 152 ────────────────────────────────────────────────────
diesel::table! {
    signup_events (id) {
        id -> Text,
        user_id -> Nullable<Text>,
        ip -> Text,
        email_domain -> Text,
        human_verified -> Integer,
        created_at -> Timestamp,
    }
}

diesel::table! {
    email_verifications (id) {
        id -> Text,
        user_id -> Text,
        email -> Text,
        token_hash -> Text,
        created_at -> Timestamp,
        expires_at -> Timestamp,
        used_at -> Nullable<Timestamp>,
        revoked_at -> Nullable<Timestamp>,
    }
}

// ── Added in migration 153 ────────────────────────────────────────────────────
diesel::table! {
    product_updates (id) {
        id -> Text,
        title -> Text,
        body -> Text,
        created_by -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
        published_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    weekly_emails (user_id, week) {
        user_id -> Text,
        week -> Text,
        sent_at -> Timestamp,
    }
}

// ── Added in migration 146 ────────────────────────────────────────────────────
diesel::table! {
    team_key_requests (id) {
        id -> Text,
        team_id -> Text,
        file_id -> Text,
        requester_id -> Text,
        message -> Nullable<Text>,
        status -> Text,
        reason -> Nullable<Text>,
        decided_by -> Nullable<Text>,
        decided_at -> Nullable<Timestamp>,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

// Added in migration 130
diesel::table! {
    team_file_shares (id) {
        id -> Text,
        team_id -> Text,
        file_id -> Text,
        role -> Text,
        shared_by -> Text,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    feature_flags (key) {
        key -> Text,
        enabled -> Integer,
        description -> Nullable<Text>,
        updated_at -> Text,
    }
}

diesel::table! {
    shared_drives (id) {
        id -> Text,
        name -> Text,
        description -> Nullable<Text>,
        created_by -> Text,
        storage_used_bytes -> BigInt,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    shared_drive_members (id) {
        id -> Text,
        shared_drive_id -> Text,
        user_id -> Text,
        user_email -> Text,
        user_name -> Text,
        role -> Text,
        added_by -> Text,
        created_at -> Timestamp,
    }
}

diesel::table! {
    legal_holds (id) {
        id -> Text,
        name -> Text,
        description -> Nullable<Text>,
        created_by -> Text,
        custodian_ids -> Text,
        is_active -> Integer,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    retention_policies (id) {
        id -> Text,
        name -> Text,
        retain_for_days -> Integer,
        applies_to_mime_type -> Nullable<Text>,
        applies_to_user_id -> Nullable<Text>,
        is_active -> Integer,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    file_legal_holds (file_id, hold_id) {
        file_id -> Text,
        hold_id -> Text,
        applied_at -> Timestamp,
    }
}

diesel::table! {
    ransomware_events (id) {
        id -> Text,
        user_id -> Text,
        triggered_at -> Timestamp,
        event_count -> Integer,
        status -> Text,
        reviewed_by -> Nullable<Text>,
        reviewed_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    siem_configs (id) {
        id -> Text,
        endpoint_url -> Text,
        api_key -> Text,
        format -> Text,
        is_active -> Integer,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    tags (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        created_at -> Timestamp,
    }
}

diesel::table! {
    file_tags (file_id, tag_id) {
        file_id -> Text,
        tag_id -> Text,
    }
}

// ── Added in migration 036 ────────────────────────────────────────────────────

diesel::table! {
    file_key_refs (id) {
        id -> Text,
        file_id -> Text,
        user_id -> Text,
        // Base64url-encoded sealed-box ciphertext of the DEK.
        encrypted_file_key -> Text,
        created_at -> Timestamp,
        // Added in migration 112: which `user_public_keys.version` the DEK
        // above is sealed to.
        key_version -> Integer,
    }
}

// ── Added in migration 038 ────────────────────────────────────────────────────

diesel::table! {
    service_registrations (name) {
        name -> Text,
        endpoint -> Text,
        version -> Text,
        health_check_url -> Text,
        registered_at -> Timestamp,
        enabled -> Integer,
        auto_update -> Integer,
    }
}

// ── Admin ─────────────────────────────────────────────────────────────────────

diesel::table! {
    custom_fonts (id) {
        id -> Text,
        display_name -> Text,
        original_filename -> Text,
        format -> Text,
        storage_key -> Text,
        uploaded_by -> Text,
        created_at -> Text,
    }
}

// ── Themes ───────────────────────────────────────────────────────────────────

diesel::table! {
    custom_themes (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        is_public -> Bool,
        color_scheme -> Text,
        tokens -> Text,
        created_at -> Text,
        updated_at -> Text,
    }
}

// ── Search ───────────────────────────────────────────────────────────────────

diesel::table! {
    search_index_snapshots (user_id) {
        user_id -> Text,
        version -> Integer,
        size_bytes -> BigInt,
        wrapped_key -> Text,
        device_id -> Nullable<Text>,
        updated_at -> Text,
    }
}

diesel::table! {
    photo_people (user_id) {
        user_id -> Text,
        version -> Integer,
        size_bytes -> BigInt,
        wrapped_key -> Text,
        key_version -> Integer,
        updated_at -> Text,
    }
}

// ── OAuth ─────────────────────────────────────────────────────────────────────

diesel::table! {
    oauth_clients (id) {
        id -> Text,
        name -> Text,
        redirect_uris -> Text,
        created_at -> Timestamp,
    }
}

diesel::table! {
    oauth_authorization_codes (code) {
        code -> Text,
        client_id -> Text,
        user_id -> Text,
        redirect_uri -> Text,
        scope -> Nullable<Text>,
        code_challenge -> Text,
        code_challenge_method -> Text,
        expires_at -> Timestamp,
        created_at -> Timestamp,
    }
}

// ── Added in migration 112 ────────────────────────────────────────────────────

diesel::table! {
    user_public_keys (user_id, version) {
        user_id -> Text,
        version -> Integer,
        // base64url Curve25519 public key.
        public_key -> Text,
        created_at -> Timestamp,
        // NULL for the one active version; set when superseded.
        retired_at -> Nullable<Timestamp>,
    }
}

// ── Key vault (added in migration 105) ───────────────────────────────────────

diesel::table! {
    user_key_vaults (user_id) {
        user_id -> Text,
        // The Curve25519 secret key encrypted under the user's master key.
        encrypted_identity -> Text,
        public_key -> Text,
        version -> Integer,
        created_at -> Timestamp,
        updated_at -> Timestamp,
    }
}

diesel::table! {
    user_key_unlocks (id) {
        id -> Text,
        user_id -> Text,
        // 'password' | 'passkey' | 'recovery'
        method -> Text,
        label -> Text,
        // The master key wrapped under this method's key-encryption key.
        encrypted_master_key -> Text,
        // Method-specific JSON: KDF parameters, or passkey credential + PRF salt.
        params -> Text,
        created_at -> Timestamp,
        last_used_at -> Nullable<Timestamp>,
    }
}

// ── Preferences ──────────────────────────────────────────────────────────────

diesel::table! {
    user_preferences (user_id, key) {
        user_id -> Text,
        key -> Text,
        value -> Text,
        updated_at -> Text,
    }
}

diesel::table! {
    user_preference_vault (user_id) {
        user_id -> Text,
        blob -> Text,
        updated_at -> Text,
    }
}

diesel::table! {
    org_preferences (key) {
        key -> Text,
        value -> Text,
        locked -> Bool,
        updated_by -> Nullable<Text>,
        updated_at -> Text,
    }
}

diesel::table! {
    team_preferences (team_id, key) {
        team_id -> Text,
        key -> Text,
        value -> Text,
        updated_by -> Nullable<Text>,
        updated_at -> Text,
    }
}

// ── Branding ──────────────────────────────────────────────────────────────────

diesel::table! {
    instance_branding (id) {
        id -> Integer,
        name -> Nullable<Text>,
        accent -> Nullable<Text>,
        sign_in_message -> Nullable<Text>,
        version -> Text,
        updated_by -> Nullable<Text>,
        updated_at -> Text,
    }
}

diesel::table! {
    instance_branding_assets (kind) {
        kind -> Text,
        mime_type -> Text,
        bytes -> Binary,
        updated_at -> Text,
    }
}

// ── Joinable relationships ────────────────────────────────────────────────────

// Auth
// ── Push notifications ───────────────────────────────────────────────────────

diesel::table! {
    push_devices (id) {
        id -> Text,
        user_id -> Text,
        kind -> Text,
        address -> Text,
        app -> Nullable<Text>,
        token_hash -> Text,
        name -> Text,
        created_at -> Timestamp,
        seen_seq -> BigInt,
        told_seq -> BigInt,
        attempts -> Integer,
        next_try_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    push_messages (seq) {
        seq -> BigInt,
        user_id -> Text,
        tag -> Text,
        title -> Text,
        body -> Text,
        path -> Text,
        created_at -> Timestamp,
        hold_until -> Nullable<Timestamp>,
    }
}

diesel::table! {
    push_settings (user_id) {
        user_id -> Text,
        reminders -> Bool,
        shares -> Bool,
        comments -> Bool,
        requests -> Bool,
        invitations -> Bool,
        quiet_from -> Nullable<Integer>,
        quiet_to -> Nullable<Integer>,
        timezone -> Text,
    }
}

diesel::table! {
    server_keys (name) {
        name -> Text,
        value -> Text,
    }
}

diesel::joinable!(refresh_tokens -> users (user_id));
diesel::joinable!(user_key_vaults -> users (user_id));
diesel::joinable!(user_key_unlocks -> users (user_id));
diesel::joinable!(invites -> users (inviter_id));
diesel::joinable!(password_resets -> users (user_id));
diesel::joinable!(email_verifications -> users (user_id));
diesel::joinable!(signup_events -> users (user_id));
diesel::joinable!(weekly_emails -> users (user_id));

// Themes
diesel::joinable!(custom_themes -> users (user_id));

// Preferences
diesel::joinable!(user_preferences -> users (user_id));
diesel::joinable!(user_preference_vault -> users (user_id));
diesel::joinable!(team_preferences -> teams (team_id));

// Search
diesel::joinable!(search_index_snapshots -> users (user_id));

// OAuth
diesel::joinable!(oauth_authorization_codes -> oauth_clients (client_id));
diesel::joinable!(oauth_authorization_codes -> users (user_id));
diesel::joinable!(totp_backup_codes -> users (user_id));
diesel::joinable!(user_profiles -> users (user_id));

// Calendar
diesel::joinable!(events -> calendars (calendar_id));
diesel::joinable!(task_list_memberships -> tasks (task_id));
diesel::joinable!(task_places -> users (user_id));
diesel::joinable!(tasks -> task_places (geo_place_id));
diesel::joinable!(task_list_memberships -> task_lists (list_id));
diesel::joinable!(task_tags -> tasks (task_id));

// Sheets
diesel::joinable!(named_ranges -> files (sheet_db_id));

// Photos
diesel::joinable!(faces -> photos (photo_id));
diesel::joinable!(face_suggestions -> faces (face_id));

// Drive
diesel::joinable!(files -> folders (folder_id));
diesel::joinable!(shortcuts -> files (target_file_id));
diesel::joinable!(file_versions -> files (file_id));
diesel::joinable!(shared_drive_members -> shared_drives (shared_drive_id));
diesel::joinable!(file_legal_holds -> legal_holds (hold_id));
diesel::joinable!(file_tags -> files (file_id));
diesel::joinable!(file_tags -> tags (tag_id));
diesel::joinable!(quota_requests -> users (user_id));

// Team Spaces
diesel::joinable!(team_members -> teams (team_id));
diesel::joinable!(team_join_requests -> teams (team_id));
diesel::joinable!(team_pages -> teams (team_id));
diesel::joinable!(team_page_versions -> team_pages (page_id));

// ── Cross-table query allowlist ───────────────────────────────────────────────

// ── Added in migration 158: CalDAV ───────────────────────────────────────────
diesel::table! {
    app_passwords (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        password_hash -> Text,
        scope -> Text,
        created_at -> Timestamp,
        last_used_at -> Nullable<Timestamp>,
        revoked_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    dav_objects (kind, object_id) {
        kind -> Text,
        object_id -> Text,
        user_id -> Text,
        uid -> Text,
        name -> Text,
        collection -> Text,
        extra -> Nullable<Text>,
    }
}

diesel::table! {
    dav_changes (seq) {
        seq -> Integer,
        user_id -> Text,
        kind -> Text,
        object_id -> Text,
        changed_at -> Timestamp,
    }
}

diesel::joinable!(app_passwords -> users (user_id));

// ── Added in migrations 162–163: personal access tokens and the audit log (#361) ──
diesel::table! {
    personal_access_tokens (id) {
        id -> Text,
        user_id -> Text,
        name -> Text,
        token_prefix -> Text,
        token_hash -> Text,
        // JSON array of `{ "permission", "resources" }`.
        scopes -> Text,
        agent_public_key -> Nullable<Text>,
        expires_at -> Nullable<Timestamp>,
        last_used_at -> Nullable<Timestamp>,
        last_used_ip -> Nullable<Text>,
        created_at -> Timestamp,
        revoked_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    audit_events (id) {
        id -> Text,
        user_id -> Text,
        actor_type -> Text,
        actor_id -> Text,
        action -> Text,
        resource_type -> Nullable<Text>,
        resource_id -> Nullable<Text>,
        status -> Integer,
        ip -> Nullable<Text>,
        created_at -> Timestamp,
    }
}

// Apps connected at `/mcp`; see `agent_docs/claude-connector.md`.
diesel::table! {
    connector_connections (id) {
        id -> Text,
        user_id -> Text,
        app -> Text,
        scopes -> Text,
        redirect_uri -> Text,
        code_hash -> Text,
        code_challenge -> Text,
        code_expires_at -> Timestamp,
        access_hash -> Nullable<Text>,
        access_expires_at -> Nullable<Timestamp>,
        refresh_hash -> Nullable<Text>,
        previous_refresh_hash -> Nullable<Text>,
        rotated_at -> Nullable<Timestamp>,
        confirmed_at -> Nullable<Timestamp>,
        last_used_at -> Nullable<Timestamp>,
        last_used_ip -> Nullable<Text>,
        created_at -> Timestamp,
        revoked_at -> Nullable<Timestamp>,
    }
}

diesel::joinable!(personal_access_tokens -> users (user_id));

diesel::allow_tables_to_appear_in_same_query!(
    // Auth
    users,
    refresh_tokens,
    push_devices,
    push_messages,
    push_settings,
    server_keys,
    totp_backup_codes,
    user_profiles,
    password_policies,
    password_history,
    signup_events,
    app_passwords,
    personal_access_tokens,
    audit_events,
    // Calendar
    dav_objects,
    dav_changes,
    calendars,
    events,
    reminders,
    event_attachments,
    event_attendees,
    event_invitations,
    invitation_messages,
    invitation_blocks,
    calendar_connections,
    calendar_links,
    task_lists,
    tasks,
    task_attachments,
    task_list_memberships,
    task_tags,
    task_places,
    // Relay
    relay_updates,
    relay_heads,
    // Docs
    doc_yjs_state,
    // Notes
    notes,
    // Links
    file_links,
    file_aliases,
    // Photos
    photos,
    photo_edits,
    locked_folder_settings,
    albums,
    album_photos,
    faces,
    face_suggestions,
    training_signals,
    user_recognition_thresholds,
    persons,
    // Sheets
    named_ranges,
    // Slides
    slide_themes,
    // Drive
    folders,
    files,
    user_quotas,
    quota_requests,
    shortcuts,
    file_versions,
    version_retention_settings,
    share_links,
    permissions,
    access_requests,
    workspace_settings,
    worker_jobs,
    worker_registrations,
    doc_suggestions,
    comments,
    comment_replies,
    notifications,
    file_activity_log,
    file_access_scores,
    file_summaries,
    file_classifications,
    shared_drives,
    shared_drive_members,
    // Team Spaces
    teams,
    team_members,
    team_join_requests,
    team_pages,
    team_page_versions,
    team_file_shares,
    team_key_requests,
    feature_flags,
    legal_holds,
    retention_policies,
    file_legal_holds,
    ransomware_events,
    siem_configs,
    tags,
    file_tags,
    file_key_refs,
    // OAuth
    oauth_clients,
    oauth_authorization_codes,
    // Admin
    custom_fonts,
    // Themes
    custom_themes,
    // Preferences
    user_preferences,
    user_preference_vault,
    org_preferences,
    team_preferences,
    // Branding
    instance_branding,
    instance_branding_assets,
    // Key vault
    user_key_vaults,
    user_key_unlocks,
    // Versioned identity keys
    user_public_keys,
    // Friend invites
    invites,
    // Password reset
    password_resets,
    // Email verification
    email_verifications,
    // Weekly email
    product_updates,
    weekly_emails,
);
