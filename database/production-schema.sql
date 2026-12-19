# 🗄️ Production Database with RLS and Encryption

-- Enable Row Level Security
ALTER DATABASE infliq SET row_security = on;

-- Create encrypted columns extension
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Users table with RLS
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) UNIQUE NOT NULL,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    name VARCHAR(100) NOT NULL,
    bio TEXT,
    avatar_url VARCHAR(500),
    phone_number VARCHAR(20),
    date_of_birth DATE,
    gender VARCHAR(20),
    nationality VARCHAR(50),
    occupation VARCHAR(100),
    education VARCHAR(100),
    relationship_status VARCHAR(20),
    location POINT,
    website VARCHAR(500),
    is_private BOOLEAN DEFAULT false,
    is_verified BOOLEAN DEFAULT false,
    is_active BOOLEAN DEFAULT true,
    email_verified BOOLEAN DEFAULT false,
    phone_verified BOOLEAN DEFAULT false,
    two_factor_enabled BOOLEAN DEFAULT false,
    two_factor_secret VARCHAR(255),
    -- Encrypted sensitive fields
    encrypted_pii BYTEA,
    encryption_key_id VARCHAR(50),
    -- Privacy settings
    show_email BOOLEAN DEFAULT false,
    show_phone_number BOOLEAN DEFAULT false,
    show_date_of_birth BOOLEAN DEFAULT false,
    show_location BOOLEAN DEFAULT false,
    -- Notification settings
    push_notifications BOOLEAN DEFAULT true,
    email_notifications BOOLEAN DEFAULT true,
    sms_notifications BOOLEAN DEFAULT false,
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    last_login_at TIMESTAMP WITH TIME ZONE,
    deleted_at TIMESTAMP WITH TIME ZONE
);

-- Enable RLS on users table
ALTER TABLE users ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only see their own data and public profiles
CREATE POLICY user_visibility_policy ON users
    FOR ALL
    TO authenticated_users
    USING (
        id = current_user_id() OR 
        (is_private = false AND deleted_at IS NULL) OR
        is_following(current_user_id(), id)
    );

-- Posts table with RLS
CREATE TABLE posts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT,
    media_urls TEXT[],
    media_types VARCHAR(20)[],
    location POINT,
    is_public BOOLEAN DEFAULT true,
    is_deleted BOOLEAN DEFAULT false,
    -- Encrypted sensitive content
    encrypted_content BYTEA,
    encryption_key_id VARCHAR(50),
    -- Engagement metrics
    like_count INTEGER DEFAULT 0,
    comment_count INTEGER DEFAULT 0,
    share_count INTEGER DEFAULT 0,
    view_count INTEGER DEFAULT 0,
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    deleted_at TIMESTAMP WITH TIME ZONE
);

-- Enable RLS on posts table
ALTER TABLE posts ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see public posts and their own posts
CREATE POLICY post_visibility_policy ON posts
    FOR ALL
    TO authenticated_users
    USING (
        user_id = current_user_id() OR 
        (is_public = true AND is_deleted = false AND deleted_at IS NULL)
    );

-- Comments table with RLS
CREATE TABLE comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    post_id UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    parent_comment_id UUID REFERENCES comments(id) ON DELETE CASCADE,
    is_deleted BOOLEAN DEFAULT false,
    -- Encrypted sensitive content
    encrypted_content BYTEA,
    encryption_key_id VARCHAR(50),
    -- Engagement metrics
    like_count INTEGER DEFAULT 0,
    reply_count INTEGER DEFAULT 0,
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    deleted_at TIMESTAMP WITH TIME ZONE
);

-- Enable RLS on comments table
ALTER TABLE comments ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see comments on posts they can see
CREATE POLICY comment_visibility_policy ON comments
    FOR ALL
    TO authenticated_users
    USING (
        EXISTS (
            SELECT 1 FROM posts 
            WHERE posts.id = comments.post_id 
            AND (
                posts.user_id = current_user_id() OR 
                (posts.is_public = true AND posts.is_deleted = false)
            )
        ) AND is_deleted = false AND deleted_at IS NULL
    );

-- Messages table with RLS
CREATE TABLE messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chat_id UUID NOT NULL,
    sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id UUID REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    message_type VARCHAR(20) DEFAULT 'text',
    media_url VARCHAR(500),
    is_deleted BOOLEAN DEFAULT false,
    is_read BOOLEAN DEFAULT false,
    -- Encrypted sensitive content
    encrypted_content BYTEA,
    encryption_key_id VARCHAR(50),
    -- Auto-deletion settings
    auto_delete_at TIMESTAMP WITH TIME ZONE,
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    deleted_at TIMESTAMP WITH TIME ZONE
);

-- Enable RLS on messages table
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only see messages they sent or received
CREATE POLICY message_visibility_policy ON messages
    FOR ALL
    TO authenticated_users
    USING (
        sender_id = current_user_id() OR 
        recipient_id = current_user_id()
    ) AND is_deleted = false AND deleted_at IS NULL;

-- Device bindings table
CREATE TABLE device_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id VARCHAR(255) NOT NULL,
    device_name VARCHAR(100) NOT NULL,
    device_type VARCHAR(20) NOT NULL,
    device_fingerprint VARCHAR(255) NOT NULL,
    os VARCHAR(50) NOT NULL,
    os_version VARCHAR(50),
    app_version VARCHAR(20),
    ip_address INET,
    user_agent TEXT,
    location JSONB,
    is_trusted BOOLEAN DEFAULT false,
    last_used_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on device_bindings table
ALTER TABLE device_bindings ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only see their own device bindings
CREATE POLICY device_binding_visibility_policy ON device_bindings
    FOR ALL
    TO authenticated_users
    USING (user_id = current_user_id());

-- Sessions table
CREATE TABLE user_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id VARCHAR(255) NOT NULL,
    session_id VARCHAR(255) UNIQUE NOT NULL,
    access_token_hash VARCHAR(255) NOT NULL,
    refresh_token_hash VARCHAR(255) NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    is_active BOOLEAN DEFAULT true,
    ip_address INET,
    user_agent TEXT,
    location JSONB,
    risk_score INTEGER DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    last_activity_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on user_sessions table
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only see their own sessions
CREATE POLICY session_visibility_policy ON user_sessions
    FOR ALL
    TO authenticated_users
    USING (user_id = current_user_id());

-- Security events table
CREATE TABLE security_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    event_type VARCHAR(50) NOT NULL,
    description TEXT NOT NULL,
    severity VARCHAR(20) DEFAULT 'medium',
    ip_address INET,
    user_agent TEXT,
    device_fingerprint VARCHAR(255),
    location JSONB,
    details JSONB,
    resolved BOOLEAN DEFAULT false,
    resolved_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on security_events table
ALTER TABLE security_events ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only see their own security events
CREATE POLICY security_event_visibility_policy ON security_events
    FOR ALL
    TO authenticated_users
    USING (user_id = current_user_id());

-- Encryption key management table
CREATE TABLE encryption_keys (
    id VARCHAR(50) PRIMARY KEY,
    key_data BYTEA NOT NULL,
    algorithm VARCHAR(20) DEFAULT 'AES-256-GCM',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    expires_at TIMESTAMP WITH TIME ZONE,
    is_active BOOLEAN DEFAULT true
);

-- Audit log table
CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    action VARCHAR(50) NOT NULL,
    resource_type VARCHAR(50) NOT NULL,
    resource_id UUID,
    old_values JSONB,
    new_values JSONB,
    ip_address INET,
    user_agent TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on audit_logs table
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only see their own audit logs
CREATE POLICY audit_log_visibility_policy ON audit_logs
    FOR ALL
    TO authenticated_users
    USING (user_id = current_user_id());

-- Functions for encryption/decryption
CREATE OR REPLACE FUNCTION encrypt_sensitive_data(data TEXT, key_id VARCHAR(50))
RETURNS BYTEA AS $$
DECLARE
    key_data BYTEA;
BEGIN
    SELECT key_data INTO key_data 
    FROM encryption_keys 
    WHERE id = key_id AND is_active = true;
    
    IF key_data IS NULL THEN
        RAISE EXCEPTION 'Encryption key not found or inactive';
    END IF;
    
    RETURN pgp_sym_encrypt(data, encode(key_data, 'base64'));
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION decrypt_sensitive_data(encrypted_data BYTEA, key_id VARCHAR(50))
RETURNS TEXT AS $$
DECLARE
    key_data BYTEA;
BEGIN
    SELECT key_data INTO key_data 
    FROM encryption_keys 
    WHERE id = key_id AND is_active = true;
    
    IF key_data IS NULL THEN
        RAISE EXCEPTION 'Encryption key not found or inactive';
    END IF;
    
    RETURN pgp_sym_decrypt(encrypted_data, encode(key_data, 'base64'));
END;
$$ LANGUAGE plpgsql;

-- Function to get current user ID from JWT
CREATE OR REPLACE FUNCTION current_user_id()
RETURNS UUID AS $$
BEGIN
    -- This would be implemented to extract user ID from JWT token
    -- For now, returning a placeholder
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Function to check if user is following another user
CREATE OR REPLACE FUNCTION is_following(follower_id UUID, following_id UUID)
RETURNS BOOLEAN AS $$
BEGIN
    -- Implementation would check follows table
    RETURN false;
END;
$$ LANGUAGE plpgsql;

-- Indexes for performance
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_users_username ON users(username);
CREATE INDEX idx_users_created_at ON users(created_at);
CREATE INDEX idx_users_deleted_at ON users(deleted_at);

CREATE INDEX idx_posts_user_id ON posts(user_id);
CREATE INDEX idx_posts_created_at ON posts(created_at);
CREATE INDEX idx_posts_is_public ON posts(is_public);
CREATE INDEX idx_posts_deleted_at ON posts(deleted_at);

CREATE INDEX idx_comments_post_id ON comments(post_id);
CREATE INDEX idx_comments_user_id ON comments(user_id);
CREATE INDEX idx_comments_created_at ON comments(created_at);
CREATE INDEX idx_comments_deleted_at ON comments(deleted_at);

CREATE INDEX idx_messages_chat_id ON messages(chat_id);
CREATE INDEX idx_messages_sender_id ON messages(sender_id);
CREATE INDEX idx_messages_recipient_id ON messages(recipient_id);
CREATE INDEX idx_messages_created_at ON messages(created_at);
CREATE INDEX idx_messages_auto_delete_at ON messages(auto_delete_at);

CREATE INDEX idx_device_bindings_user_id ON device_bindings(user_id);
CREATE INDEX idx_device_bindings_device_id ON device_bindings(device_id);
CREATE INDEX idx_device_bindings_fingerprint ON device_bindings(device_fingerprint);

CREATE INDEX idx_user_sessions_user_id ON user_sessions(user_id);
CREATE INDEX idx_user_sessions_device_id ON user_sessions(device_id);
CREATE INDEX idx_user_sessions_expires_at ON user_sessions(expires_at);
CREATE INDEX idx_user_sessions_is_active ON user_sessions(is_active);

CREATE INDEX idx_security_events_user_id ON security_events(user_id);
CREATE INDEX idx_security_events_event_type ON security_events(event_type);
CREATE INDEX idx_security_events_created_at ON security_events(created_at);
CREATE INDEX idx_security_events_severity ON security_events(severity);

CREATE INDEX idx_audit_logs_user_id ON audit_logs(user_id);
CREATE INDEX idx_audit_logs_action ON audit_logs(action);
CREATE INDEX idx_audit_logs_resource_type ON audit_logs(resource_type);
CREATE INDEX idx_audit_logs_created_at ON audit_logs(created_at);

-- Triggers for automatic updates
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_posts_updated_at BEFORE UPDATE ON posts
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_comments_updated_at BEFORE UPDATE ON comments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_messages_updated_at BEFORE UPDATE ON messages
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_device_bindings_updated_at BEFORE UPDATE ON device_bindings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Soft delete trigger
CREATE OR REPLACE FUNCTION soft_delete()
RETURNS TRIGGER AS $$
BEGIN
    NEW.deleted_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Audit trigger
CREATE OR REPLACE FUNCTION audit_trigger()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO audit_logs (
        user_id,
        action,
        resource_type,
        resource_id,
        old_values,
        new_values
    ) VALUES (
        current_user_id(),
        TG_OP,
        TG_TABLE_NAME,
        COALESCE(NEW.id, OLD.id),
        CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE NULL END,
        CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) ELSE NULL END
    );
    
    RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

-- Apply audit triggers to sensitive tables
CREATE TRIGGER users_audit_trigger
    AFTER INSERT OR UPDATE OR DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION audit_trigger();

CREATE TRIGGER posts_audit_trigger
    AFTER INSERT OR UPDATE OR DELETE ON posts
    FOR EACH ROW EXECUTE FUNCTION audit_trigger();

CREATE TRIGGER messages_audit_trigger
    AFTER INSERT OR UPDATE OR DELETE ON messages
    FOR EACH ROW EXECUTE FUNCTION audit_trigger();

-- Data retention policy (GDPR compliance)
CREATE OR REPLACE FUNCTION cleanup_expired_data()
RETURNS VOID AS $$
BEGIN
    -- Delete messages older than 1 year
    DELETE FROM messages 
    WHERE created_at < NOW() - INTERVAL '1 year' 
    AND auto_delete_at IS NOT NULL 
    AND auto_delete_at < NOW();
    
    -- Delete inactive sessions older than 30 days
    DELETE FROM user_sessions 
    WHERE last_activity_at < NOW() - INTERVAL '30 days' 
    AND is_active = false;
    
    -- Delete old security events (keep for 2 years)
    DELETE FROM security_events 
    WHERE created_at < NOW() - INTERVAL '2 years';
    
    -- Delete old audit logs (keep for 7 years)
    DELETE FROM audit_logs 
    WHERE created_at < NOW() - INTERVAL '7 years';
END;
$$ LANGUAGE plpgsql;

-- Schedule cleanup job (would be run by cron or job scheduler)
-- SELECT cron.schedule('cleanup-expired-data', '0 2 * * *', 'SELECT cleanup_expired_data();');

-- ============================================
-- LIVE DEBATE TABLES
-- ============================================

-- Live debates table (active debate sessions)
CREATE TABLE live_debates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    debate_id UUID NOT NULL, -- References fliq_debates or debates table
    title VARCHAR(255) NOT NULL,
    description TEXT,
    category VARCHAR(50) NOT NULL,
    creator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status VARCHAR(20) DEFAULT 'active', -- 'active', 'paused', 'ended'
    -- Location for map pins
    location POINT,
    latitude DECIMAL(10, 8),
    longitude DECIMAL(11, 8),
    city VARCHAR(100),
    country VARCHAR(100),
    -- Speaker management
    max_speakers INTEGER DEFAULT 8,
    current_speakers INTEGER DEFAULT 0,
    -- Viewer metrics
    viewer_count INTEGER DEFAULT 0,
    peak_viewer_count INTEGER DEFAULT 0,
    -- Timing
    started_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    ended_at TIMESTAMP WITH TIME ZONE,
    scheduled_start_time TIMESTAMP WITH TIME ZONE,
    duration_minutes INTEGER DEFAULT 60,
    -- Settings
    is_public BOOLEAN DEFAULT true,
    allow_raise_hand BOOLEAN DEFAULT true,
    require_approval_for_speakers BOOLEAN DEFAULT true,
    -- Recording
    is_recording BOOLEAN DEFAULT false,
    recording_url VARCHAR(500),
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on live_debates table
ALTER TABLE live_debates ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see public live debates
CREATE POLICY live_debate_visibility_policy ON live_debates
    FOR ALL
    TO authenticated_users
    USING (
        is_public = true OR 
        creator_id = current_user_id() OR
        EXISTS (
            SELECT 1 FROM debate_speakers 
            WHERE debate_speakers.live_debate_id = live_debates.id 
            AND debate_speakers.user_id = current_user_id()
        )
    );

-- Debate speakers table (up to 8 verified speakers per debate)
CREATE TABLE debate_speakers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    live_debate_id UUID NOT NULL REFERENCES live_debates(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- WebRTC connection info
    socket_id VARCHAR(255),
    peer_connection_id VARCHAR(255),
    -- Media state
    is_audio_enabled BOOLEAN DEFAULT true,
    is_video_enabled BOOLEAN DEFAULT false,
    is_muted BOOLEAN DEFAULT false,
    -- Speaker status
    status VARCHAR(20) DEFAULT 'active', -- 'active', 'muted', 'removed', 'left'
    raised_hand_at TIMESTAMP WITH TIME ZONE,
    -- Network quality
    connection_quality VARCHAR(20), -- 'excellent', 'good', 'fair', 'poor'
    network_stats JSONB,
    -- Timestamps
    joined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    left_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    -- Constraints
    UNIQUE(live_debate_id, user_id)
);

-- Enable RLS on debate_speakers table
ALTER TABLE debate_speakers ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see speakers in debates they can access
CREATE POLICY debate_speaker_visibility_policy ON debate_speakers
    FOR ALL
    TO authenticated_users
    USING (
        EXISTS (
            SELECT 1 FROM live_debates 
            WHERE live_debates.id = debate_speakers.live_debate_id 
            AND (
                live_debates.is_public = true OR 
                live_debates.creator_id = current_user_id() OR
                debate_speakers.user_id = current_user_id()
            )
        )
    );

-- Debate viewers table (for analytics, not all 500k stored)
CREATE TABLE debate_viewers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    live_debate_id UUID NOT NULL REFERENCES live_debates(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL, -- NULL for anonymous viewers
    socket_id VARCHAR(255),
    -- Viewer activity
    joined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    left_at TIMESTAMP WITH TIME ZONE,
    watch_duration_seconds INTEGER DEFAULT 0,
    -- Engagement
    comments_count INTEGER DEFAULT 0,
    polls_voted_count INTEGER DEFAULT 0,
    questions_submitted_count INTEGER DEFAULT 0,
    -- Device info
    device_type VARCHAR(20), -- 'mobile', 'desktop', 'tablet'
    platform VARCHAR(50), -- 'ios', 'android', 'web'
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on debate_viewers table
ALTER TABLE debate_viewers ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see their own viewer records
CREATE POLICY debate_viewer_visibility_policy ON debate_viewers
    FOR ALL
    TO authenticated_users
    USING (user_id = current_user_id() OR user_id IS NULL);

-- Live debate comments table (real-time comments from viewers)
CREATE TABLE debate_live_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    live_debate_id UUID NOT NULL REFERENCES live_debates(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    -- Moderation
    is_approved BOOLEAN DEFAULT true,
    is_deleted BOOLEAN DEFAULT false,
    moderation_reason VARCHAR(255),
    -- Engagement
    likes_count INTEGER DEFAULT 0,
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    deleted_at TIMESTAMP WITH TIME ZONE
);

-- Enable RLS on debate_live_comments table
ALTER TABLE debate_live_comments ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see approved comments in debates they can access
CREATE POLICY debate_comment_visibility_policy ON debate_live_comments
    FOR ALL
    TO authenticated_users
    USING (
        is_approved = true AND 
        is_deleted = false AND 
        deleted_at IS NULL AND
        EXISTS (
            SELECT 1 FROM live_debates 
            WHERE live_debates.id = debate_live_comments.live_debate_id 
            AND (live_debates.is_public = true OR live_debates.creator_id = current_user_id())
        )
    );

-- Live debate polls table (active polls during debate)
CREATE TABLE debate_live_polls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    live_debate_id UUID NOT NULL REFERENCES live_debates(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    options JSONB NOT NULL, -- Array of {id, text, votes}
    total_votes INTEGER DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    -- Timing
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    expires_at TIMESTAMP WITH TIME ZONE,
    ended_at TIMESTAMP WITH TIME ZONE
);

-- Enable RLS on debate_live_polls table
ALTER TABLE debate_live_polls ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see active polls in debates they can access
CREATE POLICY debate_poll_visibility_policy ON debate_live_polls
    FOR ALL
    TO authenticated_users
    USING (
        is_active = true AND
        EXISTS (
            SELECT 1 FROM live_debates 
            WHERE live_debates.id = debate_live_polls.live_debate_id 
            AND (live_debates.is_public = true OR live_debates.creator_id = current_user_id())
        )
    );

-- Poll votes table
CREATE TABLE debate_poll_votes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    poll_id UUID NOT NULL REFERENCES debate_live_polls(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    option_id VARCHAR(50) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE(poll_id, user_id)
);

-- Enable RLS on debate_poll_votes table
ALTER TABLE debate_poll_votes ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see their own votes
CREATE POLICY debate_poll_vote_visibility_policy ON debate_poll_votes
    FOR ALL
    TO authenticated_users
    USING (user_id = current_user_id());

-- Debate questions table (Q&A submissions from viewers)
CREATE TABLE debate_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    live_debate_id UUID NOT NULL REFERENCES live_debates(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    -- Moderation
    status VARCHAR(20) DEFAULT 'pending', -- 'pending', 'approved', 'rejected', 'answered'
    approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMP WITH TIME ZONE,
    -- Answer
    answer TEXT,
    answered_by UUID REFERENCES users(id) ON DELETE SET NULL,
    answered_at TIMESTAMP WITH TIME ZONE,
    -- Engagement
    upvotes_count INTEGER DEFAULT 0,
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on debate_questions table
ALTER TABLE debate_questions ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can see their own questions and approved questions
CREATE POLICY debate_question_visibility_policy ON debate_questions
    FOR ALL
    TO authenticated_users
    USING (
        user_id = current_user_id() OR
        (status = 'approved' AND EXISTS (
            SELECT 1 FROM live_debates 
            WHERE live_debates.id = debate_questions.live_debate_id 
            AND (live_debates.is_public = true OR live_debates.creator_id = current_user_id())
        ))
    );

-- Debate viewer metrics table (for analytics)
CREATE TABLE debate_viewer_metrics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    live_debate_id UUID NOT NULL REFERENCES live_debates(id) ON DELETE CASCADE,
    timestamp TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    viewer_count INTEGER NOT NULL,
    active_speakers_count INTEGER NOT NULL,
    comments_per_minute DECIMAL(10, 2) DEFAULT 0,
    engagement_score DECIMAL(5, 2) DEFAULT 0,
    -- Network metrics
    avg_connection_quality VARCHAR(20),
    -- Timestamps
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS on debate_viewer_metrics table
ALTER TABLE debate_viewer_metrics ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Only debate creators can see metrics
CREATE POLICY debate_metrics_visibility_policy ON debate_viewer_metrics
    FOR ALL
    TO authenticated_users
    USING (
        EXISTS (
            SELECT 1 FROM live_debates 
            WHERE live_debates.id = debate_viewer_metrics.live_debate_id 
            AND live_debates.creator_id = current_user_id()
        )
    );

-- Indexes for live debate tables
CREATE INDEX idx_live_debates_status ON live_debates(status);
CREATE INDEX idx_live_debates_creator_id ON live_debates(creator_id);
CREATE INDEX idx_live_debates_location ON live_debates USING GIST(location);
CREATE INDEX idx_live_debates_started_at ON live_debates(started_at);
CREATE INDEX idx_live_debates_category ON live_debates(category);

CREATE INDEX idx_debate_speakers_live_debate_id ON debate_speakers(live_debate_id);
CREATE INDEX idx_debate_speakers_user_id ON debate_speakers(user_id);
CREATE INDEX idx_debate_speakers_status ON debate_speakers(status);

CREATE INDEX idx_debate_viewers_live_debate_id ON debate_viewers(live_debate_id);
CREATE INDEX idx_debate_viewers_user_id ON debate_viewers(user_id);
CREATE INDEX idx_debate_viewers_joined_at ON debate_viewers(joined_at);

CREATE INDEX idx_debate_live_comments_live_debate_id ON debate_live_comments(live_debate_id);
CREATE INDEX idx_debate_live_comments_user_id ON debate_live_comments(user_id);
CREATE INDEX idx_debate_live_comments_created_at ON debate_live_comments(created_at);
CREATE INDEX idx_debate_live_comments_is_approved ON debate_live_comments(is_approved);

CREATE INDEX idx_debate_live_polls_live_debate_id ON debate_live_polls(live_debate_id);
CREATE INDEX idx_debate_live_polls_is_active ON debate_live_polls(is_active);

CREATE INDEX idx_debate_poll_votes_poll_id ON debate_poll_votes(poll_id);
CREATE INDEX idx_debate_poll_votes_user_id ON debate_poll_votes(user_id);

CREATE INDEX idx_debate_questions_live_debate_id ON debate_questions(live_debate_id);
CREATE INDEX idx_debate_questions_user_id ON debate_questions(user_id);
CREATE INDEX idx_debate_questions_status ON debate_questions(status);

CREATE INDEX idx_debate_viewer_metrics_live_debate_id ON debate_viewer_metrics(live_debate_id);
CREATE INDEX idx_debate_viewer_metrics_timestamp ON debate_viewer_metrics(timestamp);

-- Triggers for live debate tables
CREATE TRIGGER update_live_debates_updated_at BEFORE UPDATE ON live_debates
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_debate_speakers_updated_at BEFORE UPDATE ON debate_speakers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_debate_viewers_updated_at BEFORE UPDATE ON debate_viewers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_debate_live_comments_updated_at BEFORE UPDATE ON debate_live_comments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_debate_questions_updated_at BEFORE UPDATE ON debate_questions
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================
